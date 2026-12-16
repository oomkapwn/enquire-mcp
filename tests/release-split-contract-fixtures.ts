/** Exact file names admitted by every privileged release-handoff extractor. */
export const SPLIT_HANDOFF_FILES = Object.freeze([
  '"handoff.json"',
  '"release-files.sha256"',
  '"package.json"',
  '"server.json"',
  '"release-notes.md"',
  '"npm-package/enquire-mcp-npm.tgz"',
  '"npm-package/npm-package-manifest.json"',
  '"scripts/check-release-integrity.mjs"',
  '"scripts/npm-package-artifact.mjs"',
  '"scripts/lib/entrypoint.mjs"',
  '".github/scripts/release-mcpb-github-transaction.sh"',
  'f"artifacts/enquire-mcp-basic-{version}.mcpb"',
  'f"artifacts/enquire-mcp-basic-{version}.mcpb.sha256"',
  'f"artifacts/enquire-mcp-basic-{version}.mcpb.provenance.json"',
  'f"artifacts/enquire-mcp-basic-{version}.content-manifest.json"',
  'f"artifacts/enquire-mcp-basic-{version}.sbom.cdx.json"',
  'f"artifacts/enquire-mcp-basic-{version}.third-party-licenses.json"',
  'f"artifacts/enquire-mcp-full-{version}.tgz"',
  'f"artifacts/enquire-mcp-full-{version}.tgz.sha256"'
]);

/** Exact verify-job outputs that downstream protected environments may consume. */
export const SPLIT_VERIFY_OUTPUTS = Object.freeze({
  deadline_epoch: `\${{ steps.deadline.outputs.epoch }}`,
  version: `\${{ steps.handoff.outputs.version }}`,
  tag: `\${{ steps.handoff.outputs.tag }}`,
  source_sha: `\${{ steps.handoff.outputs.source_sha }}`,
  channel: `\${{ steps.handoff.outputs.channel }}`,
  build_run_id: `\${{ steps.mcpb_candidate.outputs.build_run_id }}`,
  npm_build_run_attempt: `\${{ steps.mcpb_candidate.outputs.npm_build_run_attempt }}`,
  release_body_sha256: `\${{ steps.release_body.outputs.sha256 }}`,
  release_body_bytes: `\${{ steps.release_body.outputs.bytes }}`,
  release_body_chars: `\${{ steps.release_body.outputs.chars }}`,
  handoff_artifact_id: `\${{ steps.handoff_upload.outputs.artifact-id }}`,
  handoff_digest: `\${{ steps.handoff_upload.outputs.artifact-digest }}`
});

/** Exact verify-job step inventory, in execution order. */
export const SPLIT_VERIFY_STEP_NAMES = Object.freeze([
  "Establish global release deadline",
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "Assert tag is on main and required CI checks passed",
  "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
  "Install deps (npm ci with retry)",
  null,
  null,
  "Verify one-build npm artifact pipeline",
  "Test exact source without npm or contents-write tokens",
  "Version consistency",
  "Audit source and published-consumer dependency graphs",
  "JSON-RPC smoke test against synthetic vault (scan + FTS5 paths)",
  "Download exact CI-gated Basic MCPB release asset",
  "Re-verify exact CI-gated Basic MCPB release asset",
  "Resolve release channel from version",
  "Prepare deterministic Basic release records",
  "Prepare deterministic Full release archive",
  "Materialize bounded GitHub Release body",
  "Preflight existing GitHub release and every release asset",
  "Assemble exact verified release handoff",
  "Upload exact verified release handoff"
]);

/** Exact ownership of every release step that crosses a publication boundary. */
export const SPLIT_STEP_OWNERS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["Download exact CI-gated Basic MCPB release asset", "verify"],
  ["Re-verify exact CI-gated Basic MCPB release asset", "verify"],
  ["Resolve release channel from version", "verify"],
  ["Prepare deterministic Basic release records", "verify"],
  ["Prepare deterministic Full release archive", "verify"],
  ["Materialize bounded GitHub Release body", "verify"],
  ["Preflight existing GitHub release and every release asset", "verify"],
  ["Assemble exact verified release handoff", "verify"],
  ["Upload exact verified release handoff", "verify"],
  ["Download and verify exact release handoff", "github_release"],
  ["Assert reviewed privileged code identity", "github_release"],
  ["Prepare draft GitHub Release", "github_release"],
  ["Upload and publish the exact reviewed GitHub Release transaction", "github_release"]
]);

/**
 * Exact GitHub Release asset inventory, in publication order.
 *
 * The npm-free release publishes the Basic MCPB bundle with its four sidecars plus the
 * deterministic Full archive with its checksum: eight assets, each enumerated once.
 */
export const SPLIT_RELEASE_ASSET_INVENTORY = Object.freeze([
  '"$ASSET"',
  '"$ASSET.sha256"',
  '"$CONTENT"',
  '"$SBOM"',
  '"$LICENSES"',
  '"$ASSET.provenance.json"',
  '"$FULL"',
  '"$FULL.sha256"'
]);

/**
 * Builds the exact shell assignment that binds the reviewed asset inventory.
 *
 * @param indent - Leading indentation of the first assignment line.
 * @param continuation - Leading indentation of the continued asset line.
 * @returns The exact `RELEASE_ASSETS=(...)` assignment text.
 */
const releaseAssetAssignment = (indent: string, continuation: string): string =>
  `${indent}RELEASE_ASSETS=(${SPLIT_RELEASE_ASSET_INVENTORY.slice(0, 5).join(" ")} \\\n` +
  `${continuation}${SPLIT_RELEASE_ASSET_INVENTORY.slice(5).join(" ")})`;

/** Exact reviewed asset assignment in raw workflow bytes. */
export const SPLIT_RELEASE_ASSET_ASSIGNMENT = releaseAssetAssignment("          ", "            ");

/** Exact reviewed asset assignment inside one parsed `run:` body. */
export const SPLIT_RELEASE_ASSET_ASSIGNMENT_BODY = releaseAssetAssignment("", "  ");

/**
 * Exact canonical-manifest binding of the Full release archive.
 *
 * The published Full archive is the canonical Linux archive bytes, and the manifest receipt
 * proves source SHA, run id, run attempt, digests and the packed inventory for it.
 */
export const SPLIT_FULL_ARCHIVE_MANIFEST_BINDING = Object.freeze(
  [
    'cp -- npm-package/enquire-mcp-npm.tgz "$FULL_ASSET"',
    "node scripts/npm-package-artifact.mjs verify \\",
    '  npm-package/npm-package-manifest.json "$FULL_ASSET" \\',
    '  "$SOURCE_SHA" "$BUILD_CI_RUN_ID" "$NPM_BUILD_RUN_ATTEMPT"'
  ].join("\n")
);

/** Exact canonical-manifest binding in raw workflow bytes. */
export const SPLIT_FULL_ARCHIVE_MANIFEST_BINDING_BYTES = Object.freeze(
  [
    '          cp -- npm-package/enquire-mcp-npm.tgz "$FULL_ASSET"',
    "          node scripts/npm-package-artifact.mjs verify \\",
    '            npm-package/npm-package-manifest.json "$FULL_ASSET" \\',
    '            "$SOURCE_SHA" "$BUILD_CI_RUN_ID" "$NPM_BUILD_RUN_ATTEMPT"'
  ].join("\n")
);

/** Exact dependency edge of the GitHub Release job onto the verify job. */
export const SPLIT_GITHUB_RELEASE_NEEDS = Object.freeze(["verify"]);

/** Publication channels that the npm-free GitHub-only release must never reach. */
export const SPLIT_FORBIDDEN_PUBLICATION_MARKERS = Object.freeze([
  "npm publish",
  "npm_publish",
  "mcp_registry",
  "registry.modelcontextprotocol.io",
  "mcp-publisher publish",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN"
]);

/** Release directive file that the reviewed release workflow must never read. */
export const SPLIT_RELEASE_DIRECTIVE_PATH = ".github/release-directive.json";

/** Reviewed hashes for exact split-release step bodies, environments, and verify inventory. */
export const SPLIT_CONTRACT_SHA256 = Object.freeze({
  integritySource: "0220761b69c597596b5190ef2bf26377182ef794c9c646af91818dc16ceae656",
  npmArtifactSource: "673b0c2ad935b052f348c7a63e8c1b464dd944520ebcfc62a238b5b4f29df0a8",
  entrypointSource: "31e3b1af3bf48c88149b20cd71fa948e492e8e0db45551ae7271a01c36d37b1b",
  githubTransactionSource: "5d9bea57f07906c5726fc0b9f441450525fee97e0891960eddfcf93a0396a1a1",
  verifySteps: "59a2c0a1d0d9db0d6920fe9c9b0f63465629c3d1ff05a43076427e193f870fb6",
  handoffAssembly: "7b7c814ed22e912b17a378312246f621339fc7768e8ce31dd514f6482ab3af3c",
  handoffDownload: "86f1e4d643035bfbeb2d7eb5554c45e31e9416ba72ef2152428731046c532832",
  githubPrepareRun: "7b616432321933651c08e5bbafec8613bcbb35fe0c497cc244f503b9772ceebe",
  githubPrepareEnv: "fefb4af1c39e0cb9cbbe0c18c5889cdcaab9e7aa6025591fe8bb8370e455d95a",
  githubTransactionRun: "1abda8f3283f580f2365ed10b3e07b6594d845d8547c48179db120219ff3a077",
  githubTransactionEnv: "0b024381ab11e009c8dd89a2a6ae4eba85277afaee808919ea9bd266e72fafcb"
});

const reviewedIdentityBody = (entries: ReadonlyArray<readonly [string, string]>) =>
  [
    "set -euo pipefail",
    "{",
    ...entries.map(([hash, path]) => `  printf '%s  %s\\n' '${hash}' '${path}'`),
    "} | sha256sum -c -"
  ].join("\n");

/** Exact privileged-source identity bodies consumed by the single downstream publication job. */
export const SPLIT_REVIEWED_IDENTITY_BODIES = Object.freeze([
  reviewedIdentityBody([
    [SPLIT_CONTRACT_SHA256.githubTransactionSource, ".github/scripts/release-mcpb-github-transaction.sh"],
    [SPLIT_CONTRACT_SHA256.integritySource, "scripts/check-release-integrity.mjs"],
    [SPLIT_CONTRACT_SHA256.entrypointSource, "scripts/lib/entrypoint.mjs"]
  ])
]);
