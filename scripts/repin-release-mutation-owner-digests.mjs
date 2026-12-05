#!/usr/bin/env node
// Repins the three reviewed ordinary-transform owner digests that cover
// tests/release-mutation-identity-audit.ts.
//
// Why it exists: `scripts/apply-transition-artifact.mjs` rewrites
// `CURRENT_HYBRID_SOURCE_SHA256` inside the audit file whenever the transition
// authority moves `current.matrixSourceSha256`. Each of those three owner digests
// is a SHA-256 over the audit file's FULL text, so that rewrite makes them stale
// and the regenerated tree fails CI until a human repins them.
//
// What it refuses. It repins only when the audit file's ONLY difference from the
// `--before` snapshot is that one constant's value, and only when all three pins
// already match the pre-change text. Any other change to the audit file, a pin
// that was already stale, a missing pin, or a second element with the same label
// exits 1 and writes nothing. The pins are located through the TypeScript AST
// inside the named `EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256_ENTRIES` array, so a
// comment or a reformatted copy elsewhere in the file is never rewritten.
//
// Usage: node scripts/repin-release-mutation-owner-digests.mjs --before <audit-snapshot> [repo-root]
// Prints `unchanged`, or one `label: old -> new` line per pin it moved.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const DEFAULT_REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const AUDIT_FILE = "tests/release-mutation-identity-audit.ts";
const META_FILE = "tests/meta-invariant-coverage.test.ts";
const ENTRIES_NAME = "EXPECTED_REVIEWED_ORDINARY_OWNER_SHA256_ENTRIES";
const MATRIX_PIN_RE = /^const CURRENT_HYBRID_SOURCE_SHA256 = "[0-9a-f]{64}";$/gmu;
const SHA256 = /^[0-9a-f]{64}$/u;
const require = createRequire(import.meta.url);

const TRANSFORMS = Object.freeze([
  Object.freeze({ ownerId: "function:releaseCaseId", label: "release case-id normalization" }),
  Object.freeze({ ownerId: "function:releaseExpectationId", label: "release expectation-id normalization" }),
  Object.freeze({ ownerId: "function:releaseRootId", label: "release root-id normalization" })
]);

function fail(message) {
  throw new Error(`release-mutation owner repin: ${message}`);
}

function ownerDigest(ts, ownerId, auditSource) {
  const sourceFile = ts.createSourceFile(
    AUDIT_FILE.split("/").pop(),
    auditSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  return createHash("sha256")
    .update(JSON.stringify({ id: ownerId, source: sourceFile.getFullText(), start: sourceFile.getStart(sourceFile) }), "utf8")
    .digest("hex");
}

function unwrapExpression(ts, node) {
  let current = node;
  while (
    current !== undefined &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * Locates the digest literal of every `[label, digest]` element of the named pin array.
 *
 * @param {typeof import("typescript")} ts TypeScript module.
 * @param {string} metaSource the meta test file's text.
 * @returns {Map<string, {start: number, end: number, text: string}>} label → digest literal span.
 */
function pinSpans(ts, metaSource) {
  const sourceFile = ts.createSourceFile(
    META_FILE.split("/").pop(),
    metaSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  let array;
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== ENTRIES_NAME) continue;
      const candidate = unwrapExpression(ts, declaration.initializer);
      if (candidate === undefined || !ts.isArrayLiteralExpression(candidate)) {
        fail(`${ENTRIES_NAME} is not an array literal`);
      }
      array = candidate;
    }
  }
  if (array === undefined) fail(`${ENTRIES_NAME} is not declared in ${META_FILE}`);

  const spans = new Map();
  for (const element of array.elements) {
    if (!ts.isArrayLiteralExpression(element) || element.elements.length !== 2) {
      fail(`${ENTRIES_NAME} holds an element that is not a [label, digest] pair`);
    }
    const [labelNode, digestNode] = element.elements;
    if (labelNode === undefined || digestNode === undefined) fail(`${ENTRIES_NAME} holds an incomplete pair`);
    if (!ts.isStringLiteralLike(labelNode) || !ts.isStringLiteralLike(digestNode)) {
      fail(`${ENTRIES_NAME} holds a non-literal label or digest`);
    }
    if (spans.has(labelNode.text)) fail(`${ENTRIES_NAME} declares "${labelNode.text}" more than once`);
    if (!SHA256.test(digestNode.text)) fail(`the pin for "${labelNode.text}" is not a lowercase SHA-256`);
    spans.set(labelNode.text, {
      start: digestNode.getStart(sourceFile),
      end: digestNode.getEnd(),
      text: digestNode.text
    });
  }
  return spans;
}

function singleMatrixPin(source) {
  const matches = [...source.matchAll(MATRIX_PIN_RE)];
  if (matches.length !== 1) {
    fail(`the audit file must declare CURRENT_HYBRID_SOURCE_SHA256 exactly once; found ${matches.length}`);
  }
  return matches[0];
}

/**
 * Recomputes the three owner digests and rewrites their live pins.
 *
 * @param {string} root repository root.
 * @param {{before: string}} options `before` is the audit file's pre-change snapshot path.
 * @returns {string[]} one `label: old -> new` line per pin that moved; empty when all match.
 */
export function repinReleaseMutationOwnerDigests(root, { before }) {
  const ts = require("typescript");
  const auditPath = join(root, AUDIT_FILE);
  const metaPath = join(root, META_FILE);
  const after = readFileSync(auditPath, "utf8");
  const previous = readFileSync(before, "utf8");
  const meta = readFileSync(metaPath, "utf8");

  const previousPin = singleMatrixPin(previous);
  const afterPin = singleMatrixPin(after);
  if (previous !== after) {
    const authorized = `${previous.slice(0, previousPin.index)}${afterPin[0]}${previous.slice(
      previousPin.index + previousPin[0].length
    )}`;
    if (authorized !== after) fail("the audit file changed outside the CURRENT_HYBRID_SOURCE_SHA256 constant");
  }

  const spans = pinSpans(ts, meta);
  const edits = [];
  const applied = [];
  for (const { ownerId, label } of TRANSFORMS) {
    const span = spans.get(label);
    if (span === undefined) fail(`${ENTRIES_NAME} has no pin for "${label}"`);
    const oldDigest = ownerDigest(ts, ownerId, previous);
    if (span.text !== oldDigest) {
      fail(`the pin for "${label}" is ${span.text}, but the pre-change audit source hashes to ${oldDigest}`);
    }
    const newDigest = previous === after ? oldDigest : ownerDigest(ts, ownerId, after);
    if (span.text === newDigest) continue;
    // The span covers the whole string literal, quotes included, so the replacement is quoted too.
    edits.push({ start: span.start, end: span.end, text: `"${newDigest}"` });
    applied.push(`${label}: ${span.text} -> ${newDigest}`);
  }

  if (edits.length > 0) {
    let next = meta;
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
      next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`;
    }
    writeFileSync(metaPath, next);
  }
  return applied;
}

function parseArgs(argv) {
  let before;
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--before") {
      before = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg !== undefined && arg.startsWith("--before=")) {
      before = arg.slice("--before=".length);
      continue;
    }
    if (arg !== undefined && arg.startsWith("-")) fail(`unknown option ${arg}`);
    if (arg !== undefined) positional.push(arg);
  }
  if (before === undefined || positional.length > 1) {
    fail("usage: node scripts/repin-release-mutation-owner-digests.mjs --before <audit-snapshot> [repo-root]");
  }
  return { root: positional[0] === undefined ? DEFAULT_REPO_ROOT : resolve(positional[0]), before: resolve(before) };
}

if (isEntrypoint(import.meta.url)) {
  try {
    const { root, before } = parseArgs(process.argv.slice(2));
    const applied = repinReleaseMutationOwnerDigests(root, { before });
    process.stdout.write(applied.length === 0 ? "unchanged\n" : `${applied.join("\n")}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
