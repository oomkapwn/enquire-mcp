#!/usr/bin/env node
// Repins the three reviewed ordinary-transform owner digests that cover
// tests/release-mutation-identity-audit.ts.
//
// Why it exists: `scripts/apply-transition-artifact.mjs` rewrites
// `CURRENT_HYBRID_SOURCE_SHA256` inside the audit file whenever the transition
// authority moves `current.matrixSourceSha256`. Each of those three owner digests
// is a SHA-256 over the audit file's FULL text, so that rewrite makes them stale
// and the regenerated tree fails CI until a human repins them. This script is the
// reviewed repin path for exactly those three pins and nothing else.
//
// The formula is `sourceOwnerSha256` from tests/meta-invariant-coverage.test.ts:
//   sha256(JSON.stringify({ id, source: sourceFile.getFullText(), start: sourceFile.getStart(sourceFile) }))
// where `id` is the mutation call's OWNER id, not the transform label.
//
// Usage: node scripts/repin-release-mutation-owner-digests.mjs [repo-root]
// Prints `unchanged`, or one `label: old -> new` line per pin it moved. Any
// unexpected shape exits 1 and writes nothing.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const DEFAULT_REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const AUDIT_FILE = "tests/release-mutation-identity-audit.ts";
const META_FILE = "tests/meta-invariant-coverage.test.ts";
const require = createRequire(import.meta.url);

const TRANSFORMS = Object.freeze([
  Object.freeze({ ownerId: "function:releaseCaseId", label: "release case-id normalization" }),
  Object.freeze({ ownerId: "function:releaseExpectationId", label: "release expectation-id normalization" }),
  Object.freeze({ ownerId: "function:releaseRootId", label: "release root-id normalization" })
]);

function fail(message) {
  throw new Error(`release-mutation owner repin: ${message}`);
}

function pinPattern(label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(\\["${escaped}", ")([0-9a-f]{64})("\\])`, "gu");
}

/**
 * Recomputes the three owner digests over the audit file and rewrites their pins.
 *
 * @param {string} root repository root.
 * @returns {string[]} one `label: old -> new` line per pin that moved; empty when all match.
 */
export function repinReleaseMutationOwnerDigests(root) {
  const auditPath = join(root, AUDIT_FILE);
  const metaPath = join(root, META_FILE);
  const ts = require("typescript");
  const auditSource = readFileSync(auditPath, "utf8");
  const sourceFile = ts.createSourceFile(
    AUDIT_FILE.split("/").pop(),
    auditSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const source = sourceFile.getFullText();
  const start = sourceFile.getStart(sourceFile);

  let meta = readFileSync(metaPath, "utf8");
  const applied = [];
  for (const { ownerId, label } of TRANSFORMS) {
    const digest = createHash("sha256").update(JSON.stringify({ id: ownerId, source, start }), "utf8").digest("hex");
    const matches = [...meta.matchAll(pinPattern(label))];
    if (matches.length !== 1) {
      fail(`expected exactly one pin for "${label}" in ${META_FILE}; found ${matches.length}`);
    }
    const current = matches[0][2];
    if (current === digest) continue;
    meta = meta.replace(pinPattern(label), `$1${digest}$3`);
    applied.push(`${label}: ${current} -> ${digest}`);
  }
  if (applied.length > 0) writeFileSync(metaPath, meta);
  return applied;
}

function parseRoot(argv) {
  if (argv.length > 1) fail("usage: node scripts/repin-release-mutation-owner-digests.mjs [repo-root]");
  return argv[0] === undefined ? DEFAULT_REPO_ROOT : resolve(argv[0]);
}

if (isEntrypoint(import.meta.url)) {
  try {
    const applied = repinReleaseMutationOwnerDigests(parseRoot(process.argv.slice(2)));
    process.stdout.write(applied.length === 0 ? "unchanged\n" : `${applied.join("\n")}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
