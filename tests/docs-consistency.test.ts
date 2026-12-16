import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { load } from "js-yaml";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectedCoverageSourceFiles } from "../scripts/lib/coverage-policy.mjs";
// @ts-expect-error — dependency-free .mjs workflow helper has no declaration file.
import { inspectReleaseDistributionWorkflow } from "../scripts/lib/oia-release-claims.mjs";
import {
  ciWorkflowReceiptDigest,
  EXPECTED_VITEST_BOOTSTRAP_FILES,
  VITEST_BOOTSTRAP_MANIFEST
} from "../scripts/lib/oia-vitest-bootstrap.mjs";
import { DEFAULT_RERANKER_ALIAS, EMBEDDING_MODELS } from "../src/embeddings.js";
import { tierServeFlags } from "../src/mcp-config.js";
import { TOOL_MANIFEST } from "../src/tool-manifest.js";
import { replaceAllExactly, replaceExactly, replaceIntegerAllExactly } from "./helpers/exact-source-mutation.js";

// Static-analysis tests: every MCP surface declared in src/tool-manifest.ts
// (single source of truth as of v3.6.0-rc.2) must be documented in
// README.md, and every tool/prompt name mentioned in README.md must be a
// real registered surface. Catches doc drift that a real audit previously
// found (e.g. README listing `summarize_recent` instead of the actual
// `summarize_recent_edits`, or a `review_tag` row missing entirely).
//
// Pre-v3.6.0-rc.2 this file regex-parsed `src/index.ts` for `registerTool(`
// patterns. After the v3.6.0-rc.2 monolith split, registration moved to
// `src/tool-registry.ts` and prompts moved to `src/prompts.ts`. Rather
// than chase the regex paths, we pivoted the **tool**-side checks onto
// `TOOL_MANIFEST` (machine-readable, type-safe). The **prompt**-side
// checks still parse `src/prompts.ts` directly via `registeredNames`.

const repoRoot = path.resolve(__dirname, "..");

async function read(rel: string): Promise<string> {
  return fs.readFile(path.join(repoRoot, rel), "utf8");
}

function graphBoostOverclaims(file: string, source: string): string[] {
  const problems: string[] = [];
  if (/\bPageRank\b/iu.test(source)) problems.push(`${file}: graph boost is not PageRank`);
  if (/graph[- ]boost[^\n]{0,160}(?:α|alpha)\s*(?:=|[×*])/iu.test(source)) {
    problems.push(`${file}: graph boost has no alpha score addend`);
  }
  return problems;
}

function benchmarkGraphBoostProblems(source: string): string[] {
  const problems: string[] = [];
  if (/1-step personalized PageRank[\s\S]{0,200}graph-boost score/iu.test(source)) {
    problems.push("benchmark fixture claims PageRank graph boost");
  }
  if (/\bconst\s+ALPHA\s*=|\bf\.score\s*\+=/u.test(source)) {
    problems.push("benchmark mutates RRF scores with an alpha addend");
  }
  if (/\btopK:\s*50\b/u.test(source)) {
    problems.push("benchmark fusion candidate cap differs from product limit formula");
  }
  return problems;
}

function rollbackRecoveryDisclosureProblems(source: string): string[] {
  const problems: string[] = [];
  if (!/<vault>\/\.enquire-rollback\/<128-bit-random-namespace>\/<original-basename>/u.test(source)) {
    problems.push("missing exact rollback recovery location");
  }
  if (!/exact raw\s+bytes/iu.test(source)) problems.push("missing raw snapshot disclosure");
  if (!/original source\/destination path must pass[\s\S]{0,180}visibility checks/iu.test(source)) {
    problems.push("missing original-path admission boundary");
  }
  if (!/does not reapply `--read-paths` or `--exclude-glob`/u.test(source)) {
    problems.push("missing derived-path privacy-filter exception");
  }
  if (!/hidden-path policy[\s\S]{0,100}prevents MCP tools\s+from reading/iu.test(source)) {
    problems.push("missing public-read exclusion");
  }
  if (!/mode `0700`/u.test(source)) problems.push("missing recovery namespace permissions");
  if (!/Successfully written recovery snapshots[\s\S]{0,320}manually purges\s+`\.enquire-rollback\/`/iu.test(source)) {
    problems.push("missing manual retention and purge disclosure");
  }
  if (!/Stop every write-enabled enquire\s+process[\s\S]{0,120}before inspection and purge/iu.test(source)) {
    problems.push("missing stopped-process purge boundary");
  }
  if (!/None of `clear-cache`[\s\S]{0,180}`prune` removes[\s\S]{0,80}`\.enquire-rollback\/`/u.test(source)) {
    problems.push("missing clear-command non-erasure disclosure");
  }
  return problems;
}

function rollbackRecoveryAgentSurfaceProblems(file: string, source: string): string[] {
  const problems: string[] = [];
  if (!/`.enquire-rollback\/`/u.test(source)) problems.push(`${file}: missing recovery namespace`);
  if (!/exact raw\s+(?:bytes|snapshot)|raw vault-local artifacts/iu.test(source)) {
    problems.push(`${file}: missing raw-byte disclosure`);
  }
  if (!/`--read-paths`[\s\S]{0,180}`--exclude-glob`|`--exclude-glob`[\s\S]{0,180}`--read-paths`/u.test(source)) {
    problems.push(`${file}: missing original-filter boundary`);
  }
  if (!/(?:tools|MCP tools) (?:still )?cannot read|invisible to tools/iu.test(source)) {
    problems.push(`${file}: missing public-read exclusion`);
  }
  if (!/purge (?:it|them) manually|purges it manually/iu.test(source)) {
    problems.push(`${file}: missing manual purge`);
  }
  if (!/clear\/prune commands do not remove/iu.test(source)) {
    problems.push(`${file}: missing clear-command non-erasure`);
  }
  if (!/SECURITY\.md|security policy/iu.test(source)) problems.push(`${file}: missing security-policy pointer`);
  return problems;
}

function baseQueryApiContractProblems(source: string): string[] {
  const start = source.indexOf("## `obsidian_query_base`");
  const end = source.indexOf("\n## `", Math.max(0, start + 1));
  const section = start >= 0 ? source.slice(start, end > start ? end : source.length) : "";
  const problems: string[] = [];
  if (section.length === 0) problems.push("missing obsidian_query_base section");
  if (
    !section.includes(
      "{ base_path, view: string | null, total_matched: number, total_matched_exact: boolean, skipped_note_count: number, skipped_notes: string[], truncated: boolean, matches: Array<{ path, title, matched_on: Record<string, unknown> }>, unevaluated_predicates: string[] }"
    )
  ) {
    problems.push("stale BaseQueryResult return shape");
  }
  if (section.includes("frontmatter_subset")) problems.push("removed frontmatter_subset field remains");
  // CL-B1b: the contract changed shape, not strictness. An incomplete WALK still
  // rejects; a single unadmittable NOTE is skipped and reported. Both halves are
  // pinned, because dropping either one is the drift that matters: losing the
  // walk rejection re-admits a silently partial count, and losing the skip
  // disclosure re-admits a `total_matched` that lies by omission.
  if (!/incomplete bounded vault walk still rejects outright/u.test(section)) {
    problems.push("missing incomplete-walk rejection contract");
  }
  if (!/clears `total_matched_exact`, which makes `total_matched` a lower bound/u.test(section)) {
    problems.push("missing skipped-note inexactness contract");
  }
  return problems;
}

function v4HistoryAttributionProblems(llms: string, context: string): string[] {
  const rc1Line = llms.split("\n").find((line) => line.startsWith("- **v4.0.0-rc.1:**")) ?? "";
  const currentLine =
    llms.split("\n").find((line) => line.startsWith("- **v4.0.0 current persistence boundary:**")) ?? "";
  const problems: string[] = [];
  if (!/on-disk persistence behavior remained compatible with v3 at that release/u.test(rc1Line)) {
    problems.push("llms.txt: rc.1 compatibility boundary missing");
  }
  if (/exact family suffix|format 4/iu.test(rc1Line)) {
    problems.push("llms.txt: later persistence break attributed to rc.1");
  }
  if (!/exact family suffixes/u.test(currentLine) || !/metadata format 4/u.test(currentLine)) {
    problems.push("llms.txt: current v4.0.0 persistence boundary missing");
  }
  if (!/v4\.0\.0-rc\.1[\s\S]{0,180}kept on-disk persistence formats compatible/u.test(context)) {
    problems.push("llms-ctx.txt: rc.1 compatibility boundary missing");
  }
  if (!/current `v4\.0\.0`[\s\S]{0,300}exact family suffixes[\s\S]{0,180}metadata format 4/u.test(context)) {
    problems.push("llms-ctx.txt: current v4.0.0 persistence boundary missing");
  }
  return problems;
}

async function refreshVitestBootstrapFixtureReceipt(root: string): Promise<void> {
  const lines: string[] = [];
  for (const filename of EXPECTED_VITEST_BOOTSTRAP_FILES) {
    const absolute = path.join(root, ...filename.split("/"));
    const digest =
      filename === ".github/workflows/ci.yml"
        ? ciWorkflowReceiptDigest(await fs.readFile(absolute, "utf8"))
        : createHash("sha256")
            .update(await fs.readFile(absolute))
            .digest("hex");
    lines.push(`${digest}  ${filename}`);
  }
  const manifest = `${lines.join("\n")}\n`;
  await fs.writeFile(path.join(root, ...VITEST_BOOTSTRAP_MANIFEST.split("/")), manifest);
  const manifestDigest = createHash("sha256").update(manifest).digest("hex");
  const ciPath = path.join(root, ".github", "workflows", "ci.yml");
  const ciSource = await fs.readFile(ciPath, "utf8");
  const carriers = [...ciSource.matchAll(/^ {10}expected_manifest_sha=([0-9a-f]{64})$/gmu)];
  const carrierDigest = carriers[0]?.[1];
  if (carriers.length !== 1 || carrierDigest === undefined) {
    throw new Error(`expected one bootstrap receipt carrier, found ${carriers.length}`);
  }
  const carrierToken = `expected_manifest_sha=${carrierDigest}`;
  const carrierOffset = ciSource.indexOf(carrierToken);
  if (carrierOffset < 0) throw new Error("expected bootstrap receipt carrier token");
  await fs.writeFile(
    ciPath,
    ciSource.slice(0, carrierOffset) +
      `expected_manifest_sha=${manifestDigest}` +
      ciSource.slice(carrierOffset + carrierToken.length)
  );
}

function registeredNames(src: string, fn: "registerTool" | "registerPrompt"): Set<string> {
  // Grab the first string-literal arg of every fn(...) call.
  const re = new RegExp(`${fn}\\(\\s*"([^"]+)"`, "g");
  return new Set([...src.matchAll(re)].map((m) => m[1] ?? ""));
}

/** Set of all registered tool names from the v3.6.0-rc.2 manifest. */
function manifestToolNames(): Set<string> {
  return new Set(TOOL_MANIFEST.map((t) => t.name));
}

function mentionedToolNames(readme: string): Set<string> {
  // README references tools as inline code: `obsidian_xxx`.
  return new Set([...readme.matchAll(/`(obsidian_[a-z_]+)`/g)].map((m) => m[1] ?? ""));
}

function mentionedPromptNames(readme: string): Set<string> {
  // README references prompts as inline code: `summarize_recent_edits`, etc.
  // We only treat a name as a "prompt mention" if it looks snake_case and
  // appears in the table cell that lists prompts (the `MCP prompts (...)` row).
  // Match the cell content between parens after `MCP prompts`.
  const cell = /MCP prompts\*\*\s*\(([^)]+)\)/.exec(readme);
  if (!cell) return new Set();
  return new Set([...cell[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1] ?? ""));
}

/**
 * v3.10.0-rc.48 — slice the `## MCP prompts` section of docs/api.md (up to the
 * next `## ` heading) so the prompts-table invariant pins the TABLE, not stray
 * prose mentions elsewhere in the doc.
 */
function apiMdPromptsSection(apiMd: string): string {
  const start = apiMd.indexOf("## MCP prompts");
  if (start < 0) return "";
  const rest = apiMd.slice(start + "## MCP prompts".length);
  const next = rest.indexOf("\n## ");
  return next < 0 ? rest : rest.slice(0, next);
}

/** Registered prompt names absent (as a `code-span`) from a docs section. */
function promptsMissingFrom(section: string, registered: Set<string>): string[] {
  return [...registered].filter((p) => !new RegExp(`\`${p}\``).test(section));
}

function boundedSection(source: string, start: string, end: string): string {
  const startAt = source.indexOf(start);
  if (startAt < 0) return "";
  const endAt = source.indexOf(end, startAt + start.length);
  return endAt < 0 ? source.slice(startAt) : source.slice(startAt, endAt);
}

function pdfOcrPublicContractProblems(readPdf: string, ocrPdf: string): string[] {
  const normalize = (text: string): string => {
    const normalizedQuotes = text.replace(/["'`]/g, "");
    const normalizedWhitespace = normalizedQuotes.replace(/\s+/g, " ");
    return normalizedWhitespace.toLowerCase();
  };
  const read = normalize(readPdf);
  const ocr = normalize(ocrPdf);
  const problems: string[] = [];
  const requireAll = (surface: string, label: string, needles: readonly string[]): void => {
    for (const needle of needles) {
      if (!surface.includes(needle)) problems.push(`${label} missing ${needle}`);
    }
  };
  const shared = [
    "status: ok | empty | failed",
    "complete",
    "utf-8",
    "item",
    "node",
    "page-result",
    "aggregate",
    "stops before later pages",
    "single bounded"
  ] as const;
  requireAll(read, "read_pdf", [...shared, "pdf_text_budget_exceeded"]);
  requireAll(ocr, "ocr_pdf", [...shared, "ocr_text_budget_exceeded", "finite", "null", "never nan"]);
  return problems;
}

const PUBLIC_READMES = [
  "README.md",
  "README.zh.md",
  "README.es.md",
  "README.hi.md",
  "README.ar.md",
  "README.ru.md",
  "README.pt.md",
  "README.fr.md",
  "README.ja.md",
  "README.ko.md",
  "README.de.md"
] as const;

function containsExactInteger(text: string, value: number): boolean {
  return new RegExp(`(?:^|\\D)${value}(?:\\D|$)`).test(text);
}

type PreviewFontEntry = Readonly<{
  file: string;
  sha256: string;
  family: string;
  subfamily: string;
  fullName: string;
  version: string;
  postScriptName: string;
  copyright: string;
  embeddedLicenseDescription: string;
  embeddedLicenseUrl: string;
}>;

type PreviewFontProvenance = Readonly<{
  schemaVersion: number;
  source: Readonly<{
    repository: string;
    tag: string;
    commit: string;
    releaseUrl: string;
    archiveUrl: string;
    archiveSha256: string;
    archiveDirectory: string;
  }>;
  license: Readonly<{
    file: string;
    spdx: string;
    sha256: string;
    reservedFontNames: readonly string[];
  }>;
  fonts: readonly PreviewFontEntry[];
}>;

type PreviewFontEvidence = Readonly<{
  manifestRaw: string;
  bundled: ReadonlyMap<string, Buffer>;
}>;

const PREVIEW_FONT_SOURCE = Object.freeze({
  repository: "https://github.com/liberationfonts/liberation-fonts",
  tag: "2.1.5",
  commit: "4b0192046158094654e865245832c66d2104219e",
  releaseUrl: "https://github.com/liberationfonts/liberation-fonts/releases/tag/2.1.5",
  archiveUrl: "https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz",
  archiveSha256: "7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0",
  archiveDirectory: "liberation-fonts-ttf-2.1.5"
});

describe("graph-boost claim truth", () => {
  it("rejects PageRank/alpha across current source, benchmark/agent docs, and every README", async () => {
    const readmes = (await fs.readdir(repoRoot)).filter((name) => /^README(?:\.[^.]+)?\.md$/u.test(name));
    expect(readmes.length, "canonical README plus translations must be scanned").toBeGreaterThan(1);
    const files = ["src/tools/search.ts", "docs/benchmarks.md", "llms.txt", ...readmes];
    const problems: string[] = [];
    for (const file of files) problems.push(...graphBoostOverclaims(file, await read(file)));
    expect(problems).toEqual([]);

    const search = await read("src/tools/search.ts");
    const benchmarks = await read("docs/benchmarks.md");
    const benchmarkRunner = await read("scripts/run-benchmarks.mjs");
    expect(search).toContain("equal RRF-score ties");
    expect(search).toContain("score addend");
    expect(benchmarks).toContain("in-degree tie-break (no score addend)");
    expect(benchmarkGraphBoostProblems(benchmarkRunner)).toEqual([]);
    expect(benchmarkRunner).toContain("fused = applyBenchmarkGraphTieBreak(fused, outLinks);");
    expect(benchmarkRunner).toContain("const fusionTopK = Math.max(resultLimit * 4, 30);");
    expect(benchmarkRunner).toContain("{ topK: fusionTopK }");
    expect(benchmarkRunner).toContain("const scoreCmp = b.score - a.score;");
    expect(benchmarkRunner).toContain("return (inDegreeById.get(b.id) ?? 0) - (inDegreeById.get(a.id) ?? 0);");
  });

  it("flags the former PageRank and alpha claims (NEGATIVE control)", () => {
    expect(graphBoostOverclaims("fixture.md", "graph-boost reranks via 1-step personalised PageRank")).toEqual([
      "fixture.md: graph boost is not PageRank"
    ]);
    expect(graphBoostOverclaims("fixture.md", "wikilink graph-boost (α=0.005)")).toEqual([
      "fixture.md: graph boost has no alpha score addend"
    ]);
    expect(graphBoostOverclaims("fixture.md", "graph-boost (α × wikilink in-degree)")).toEqual([
      "fixture.md: graph boost has no alpha score addend"
    ]);
    expect(
      benchmarkGraphBoostProblems(
        "const ALPHA = 0.005; for (const f of fused) if (inDegree > 0) f.score += ALPHA * inDegree;"
      )
    ).toEqual(["benchmark mutates RRF scores with an alpha addend"]);
    expect(
      benchmarkGraphBoostProblems(
        "a 1-step personalized PageRank seeded by candidates produces a small graph-boost score"
      )
    ).toEqual(["benchmark fixture claims PageRank graph boost"]);
    expect(benchmarkGraphBoostProblems("reciprocalRankFusion(arms, { topK: 50 })")).toEqual([
      "benchmark fusion candidate cap differs from product limit formula"
    ]);
  });
});

const PREVIEW_FONT_SHA256 = Object.freeze({
  "LiberationSans-Regular.ttf": "76d04c18ea243f426b7de1f3ad208e927008f961dc5945e5aad352d0dfde8ee8",
  "LiberationSans-Bold.ttf": "788abee4c806d660e8aee46689dd8540cd4bb98da03dcc9d171ce3efd99a9173"
});
const PREVIEW_FONT_LICENSE_SHA256 = "93fed46019c38bbe566b479d22148e2e8a1e85ada614accb0211c37b2c61c19b";

const PREVIEW_FONT_NAME_IDS = {
  copyright: 0,
  family: 1,
  subfamily: 2,
  fullName: 4,
  version: 5,
  postScriptName: 6,
  embeddedLicenseDescription: 13,
  embeddedLicenseUrl: 14
} as const;

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Read platform-independent Unicode/Windows records from a TrueType `name` table. */
function openTypeNames(font: Buffer): ReadonlyMap<number, ReadonlySet<string>> {
  if (font.length < 12) throw new Error("truncated sfnt header");
  const tableCount = font.readUInt16BE(4);
  let nameTableOffset = -1;
  let nameTableLength = -1;
  for (let index = 0; index < tableCount; index++) {
    const recordOffset = 12 + index * 16;
    if (recordOffset + 16 > font.length) throw new Error("truncated sfnt directory");
    if (font.toString("ascii", recordOffset, recordOffset + 4) !== "name") continue;
    nameTableOffset = font.readUInt32BE(recordOffset + 8);
    nameTableLength = font.readUInt32BE(recordOffset + 12);
  }
  if (nameTableOffset < 0 || nameTableOffset + nameTableLength > font.length) {
    throw new Error("missing or truncated sfnt name table");
  }
  const recordCount = font.readUInt16BE(nameTableOffset + 2);
  const storageOffset = nameTableOffset + font.readUInt16BE(nameTableOffset + 4);
  const names = new Map<number, Set<string>>();
  for (let index = 0; index < recordCount; index++) {
    const recordOffset = nameTableOffset + 6 + index * 12;
    if (recordOffset + 12 > nameTableOffset + nameTableLength) throw new Error("truncated name record");
    const platform = font.readUInt16BE(recordOffset);
    if (platform !== 0 && platform !== 3) continue;
    const nameId = font.readUInt16BE(recordOffset + 6);
    const length = font.readUInt16BE(recordOffset + 8);
    const valueOffset = storageOffset + font.readUInt16BE(recordOffset + 10);
    if (valueOffset + length > nameTableOffset + nameTableLength || length % 2 !== 0) {
      throw new Error("invalid UTF-16BE name record");
    }
    let value = "";
    for (let offset = valueOffset; offset < valueOffset + length; offset += 2) {
      value += String.fromCharCode(font.readUInt16BE(offset));
    }
    const values = names.get(nameId) ?? new Set<string>();
    values.add(value);
    names.set(nameId, values);
  }
  return names;
}

/** Bind committed font bytes and embedded rights metadata to one reviewed rights-holder release. */
function previewFontProvenanceProblems(evidence: PreviewFontEvidence): string[] {
  const problems: string[] = [];
  let manifest: PreviewFontProvenance;
  try {
    manifest = JSON.parse(evidence.manifestRaw) as PreviewFontProvenance;
  } catch {
    return ["invalid font provenance JSON"];
  }
  if (manifest.schemaVersion !== 1) problems.push("unsupported font provenance schema");
  if (JSON.stringify(manifest.source) !== JSON.stringify(PREVIEW_FONT_SOURCE)) {
    problems.push("font rights-holder release is not locked");
  }

  const expectedFiles = ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf"];
  if (manifest.fonts?.map((font) => font.file).join("\n") !== expectedFiles.join("\n")) {
    problems.push("font manifest file set or order drift");
  }
  for (const font of manifest.fonts ?? []) {
    const bundled = evidence.bundled.get(font.file);
    if (!bundled) {
      problems.push(`missing font evidence ${font.file}`);
      continue;
    }
    const reviewedSha256 = PREVIEW_FONT_SHA256[font.file as keyof typeof PREVIEW_FONT_SHA256];
    if (reviewedSha256 === undefined || font.sha256 !== reviewedSha256) {
      problems.push(`reviewed release digest drift ${font.file}`);
    }
    if (sha256(bundled) !== font.sha256) problems.push(`bundled digest drift ${font.file}`);
    if (
      font.version !== "Version 2.1.5" ||
      font.embeddedLicenseDescription !== "Licensed under the SIL Open Font License, Version 1.1" ||
      font.embeddedLicenseUrl !== "http://scripts.sil.org/OFL" ||
      !font.copyright.includes("2010 Google Corporation") ||
      !font.copyright.includes("2012 Red Hat, Inc.")
    ) {
      problems.push(`embedded font rights drift ${font.file}`);
    }
    try {
      const names = openTypeNames(bundled);
      for (const [field, nameId] of Object.entries(PREVIEW_FONT_NAME_IDS) as [keyof PreviewFontEntry, number][]) {
        if (!names.get(nameId)?.has(font[field])) problems.push(`font metadata drift ${font.file}:${field}`);
      }
    } catch {
      problems.push(`invalid OpenType font ${font.file}`);
    }
  }

  const license = evidence.bundled.get(manifest.license?.file);
  if (!license) {
    problems.push("missing font license evidence");
  } else {
    const licenseText = license.toString("utf8");
    if (manifest.license.sha256 !== PREVIEW_FONT_LICENSE_SHA256) problems.push("reviewed license digest drift");
    if (sha256(license) !== manifest.license.sha256) problems.push("font license digest drift");
    if (manifest.license.spdx !== "OFL-1.1" || !licenseText.includes("SIL OPEN FONT LICENSE Version 1.1")) {
      problems.push("font license identifier drift");
    }
    for (const reservedName of ["Arimo", "Tinos", "Cousine", "Liberation"]) {
      if (!manifest.license.reservedFontNames?.includes(reservedName) || !licenseText.includes(reservedName)) {
        problems.push(`missing reserved font name ${reservedName}`);
      }
    }
    for (const copyright of ["2010 Google Corporation", "2012 Red Hat, Inc."]) {
      if (!licenseText.includes(copyright)) problems.push(`missing font license copyright ${copyright}`);
    }
  }
  return problems;
}

type McpbDocumentationContract = Readonly<{
  version: string;
  toolCount: number;
  promptCount: number;
  nodeFloor: string;
}>;

type McpbDocumentationExpectations = Readonly<{
  assetFilename: boolean;
  releaseTag: boolean;
}>;

/** Keep only the local context around MCPB claims so unrelated numbers cannot satisfy the guard. */
function mcpbClaimRegion(markdown: string): string {
  const lines = markdown.split("\n");
  const selected = new Set<number>();
  for (let index = 0; index < lines.length; index++) {
    if (!/MCPB|enquire-mcp-basic/u.test(lines[index] ?? "")) continue;
    for (let offset = 0; offset <= 8 && index + offset < lines.length; offset++) selected.add(index + offset);
  }
  return [...selected]
    .sort((left, right) => left - right)
    .map((index) => lines[index] ?? "")
    .join("\n");
}

/** Characters that end a URL token: whitespace and the link, attribute and bracket delimiters. */
const RELEASE_URL_TERMINATOR = /[\s)\]}"'<>`]/u;

/**
 * Whether the text carries the exact release tag URL for `version`.
 *
 * An rc tag URL contains the stable tag URL as a prefix (`/releases/tag/v4.0.0-rc.9`
 * starts with `/releases/tag/v4.0.0`), so a plain substring test accepts an rc URL as
 * the stable tag. The stable tag counts only when the URL token that carries it ends
 * exactly at the tag: the next character must be the end of the text, whitespace or a
 * link, attribute or bracket delimiter. Every other character can continue a URL path
 * or a git tag name, so `-rc.9`, `+build`, `/other`, `%2Drc.9`, `,other`, `;other` and
 * `!other` do not pass as the stable tag.
 */
function hasExactReleaseTag(text: string, version: string): boolean {
  const needle = `/releases/tag/v${version}`;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const next = text[at + needle.length] ?? "";
    if (!next || RELEASE_URL_TERMINATOR.test(next)) return true;
  }
  return false;
}

/**
 * How many canonical repository release URLs for `version` the text carries.
 *
 * The generic detector accepts any host, so a surface whose release links must point at
 * this repository counts the complete canonical URL instead; the URL token must end
 * exactly at the tag, as in {@link hasExactReleaseTag}.
 */
function canonicalReleaseUrlCount(text: string, version: string): number {
  const needle = `https://github.com/oomkapwn/enquire-mcp/releases/tag/v${version}`;
  let count = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const next = text[at + needle.length] ?? "";
    if (!next || RELEASE_URL_TERMINATOR.test(next)) count += 1;
  }
  return count;
}

/** Compare one public MCPB claim surface with the canonical manifest contract. */
function mcpbDocumentationProblems(
  markdown: string,
  contract: McpbDocumentationContract,
  expectations: McpbDocumentationExpectations
): string[] {
  const region = mcpbClaimRegion(markdown);
  const problems: string[] = [];
  if (!region) return ["missing MCPB claim region"];
  if (!region.includes(contract.version)) problems.push("MCPB version drift");
  if (expectations.releaseTag && !hasExactReleaseTag(region, contract.version)) {
    problems.push("MCPB release tag drift");
  }
  if (expectations.assetFilename && !region.includes(`enquire-mcp-basic-${contract.version}.mcpb`)) {
    problems.push("MCPB asset filename drift");
  }
  const toolCount = String(contract.toolCount);
  if (
    !region.includes(`**${toolCount}`) &&
    !new RegExp(`\\b${toolCount}(?:-tool|\\s+read-only tools?)\\b`, "iu").test(region)
  ) {
    problems.push("MCPB tool count drift");
  }
  const promptCountPresent =
    contract.promptCount === 0
      ? region.includes("**0") || /\bzero(?:-prompt|\s+prompts?)\b/iu.test(region)
      : new RegExp(`\\b${contract.promptCount}\\s+(?:MCP[ -]?)?prompts?\\b`, "iu").test(region);
  if (!promptCountPresent) problems.push("MCPB prompt count drift");
  const nodeMajorMinor = /(?:>=)?(\d+\.\d+)/u.exec(contract.nodeFloor)?.[1] ?? "";
  if (!nodeMajorMinor || !region.includes(`Node.js ${nodeMajorMinor}`)) problems.push("MCPB Node floor drift");
  const stalePatterns = [
    /\bplanned MCPB\b/iu,
    /\bstatic checkpoint\b/iu,
    /\bstatic implementation\b/iu,
    /\bafter final-v4 replay\b/iu,
    /\bwill provide\b/iu,
    /\bpublication remain(?:s)? pending\b/iu,
    /\bremote runtime evidence[^.\n]*\bpending\b/iu,
    /\bdoes not claim[^.\n]*\bpublished\b/iu
  ];
  if (stalePatterns.some((pattern) => pattern.test(region))) problems.push("stale MCPB publication status");
  return problems;
}

/**
 * Validate the two CI rows shared by every localized README.
 *
 * Numeric branch-protection state is a dated live snapshot; the release-required
 * count and job semantics come from the tracked workflows. Language-neutral
 * identifiers keep the check usable across all 11 translations.
 */
function publicCiPostureProblems(
  markdown: string,
  releaseRequired: number,
  branchProtected: number,
  actualTests: number
): string[] {
  const rows = markdown.split("\n").filter((line) => line.startsWith("| **") && line.includes("CI"));
  const detail = rows.find((line) => line.startsWith("| **CI** |")) ?? "";
  const summary = rows.find((line) => line !== detail) ?? "";
  const problems: string[] = [];
  if (!detail) problems.push("missing detailed CI row");
  if (!summary) problems.push("missing summary CI row");
  if (!containsExactInteger(summary, actualTests)) problems.push(`summary missing exact test count ${actualTests}`);
  for (const [label, row] of [
    ["summary", summary],
    ["detail", detail]
  ] as const) {
    if (!containsExactInteger(row, releaseRequired)) {
      problems.push(`${label} missing ${releaseRequired} release-required`);
    }
    if (!containsExactInteger(row, branchProtected)) {
      problems.push(`${label} missing ${branchProtected} branch-protected`);
    }
    if (/(?:^|\D)5(?:\D|$)/.test(row)) problems.push(`${label} still carries the stale five-advisory count`);
    if (/(?:^|\D)7(?:\D|$)/.test(row)) problems.push(`${label} still carries the stale branch-protection count`);
  }
  for (const marker of [
    "docs",
    "oia",
    "test-windows",
    "test-macos",
    "continue-on-error",
    "docker",
    "CodeQL",
    "release.yml",
    "mcpb-basic",
    "2026-08-21"
  ]) {
    if (!detail.includes(marker)) problems.push(`detail missing ${marker}`);
  }
  return problems;
}

function publicTestCommandProblems(markdown: string, actualTests: number): string[] {
  const line = markdown.split("\n").find((candidate) => candidate.trimStart().startsWith("npm test")) ?? "";
  if (!line) return [];
  const numbers = [...line.matchAll(/\d+/g)].map((match) => Number.parseInt(match[0], 10));
  const problems: string[] = [];
  if (!numbers.includes(actualTests)) problems.push(`npm test line missing exact test count ${actualTests}`);
  for (const value of numbers) {
    if (value !== actualTests) problems.push(`npm test line carries unverified numeric duration/count ${value}`);
  }
  return problems;
}

function hybridOnboardingProblems(
  markdown: string,
  defaultReranker: string,
  requiredServeFlags: readonly string[]
): string[] {
  const problems: string[] = [];
  // v4 PR A: npm is no longer a distribution channel, so the onboarding must
  // start from the GitHub Release Full archive instead of an npm global install.
  // The published v4.0.0-rc.9 release predates that archive, so the surfaces
  // name the version placeholder instead of a file no release carries yet.
  const install = markdown.indexOf("enquire-mcp-full-<version>.tgz");
  const version = markdown.indexOf("enquire-mcp --version", Math.max(0, install));
  const firstRunCommand = "enquire-mcp first-run --tier hybrid --client claude-desktop --vault <path>";
  const firstRunPreview = markdown.indexOf(`${firstRunCommand}\n`, Math.max(0, version));
  const firstRunApply = markdown.indexOf(`${firstRunCommand} --apply`, Math.max(0, firstRunPreview));
  const setup = markdown.indexOf("enquire-mcp setup --vault <path>");
  const reranker = markdown.indexOf(`enquire-mcp install-model ${defaultReranker}`, Math.max(0, setup));
  const doctor = markdown.indexOf("enquire-mcp doctor --tier hybrid --vault <path>", Math.max(0, reranker));
  const configure = markdown.indexOf(
    "enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>",
    Math.max(0, doctor)
  );
  const serve = markdown.indexOf("enquire-mcp serve --vault <path>", Math.max(0, configure));
  if (install < 0) problems.push("missing Full release archive name");
  if (version < 0) problems.push("missing version verification");
  if (firstRunPreview < 0) problems.push("missing non-destructive first-run preview");
  if (firstRunApply < 0) problems.push("missing explicit first-run apply");
  if (setup < 0) problems.push("missing setup");
  if (reranker < 0) problems.push("missing reranker cache");
  if (doctor < 0) problems.push("missing tiered doctor");
  if (configure < 0) problems.push("missing physical configure step");
  if (serve < 0) problems.push("missing serve");
  if (
    !(
      install >= 0 &&
      install < version &&
      version < firstRunPreview &&
      firstRunPreview < firstRunApply &&
      firstRunApply < setup &&
      setup < reranker &&
      reranker < doctor &&
      doctor < configure &&
      configure < serve
    )
  ) {
    problems.push("hybrid commands out of order");
  }
  const serveLine = serve < 0 ? "" : (markdown.slice(serve).split("\n")[0] ?? "");
  for (const flag of requiredServeFlags) {
    if (!serveLine.includes(flag)) problems.push(`serve missing ${flag}`);
  }
  // v4 PR A: npm is no longer a distribution channel, so no npx form of the package may appear in
  // the onboarding sequence — with or without a version suffix.
  if (markdown.includes("npx -y @oomkapwn/enquire-mcp")) {
    problems.push("npx-only preflight can drift physical cache roots");
  }
  return problems;
}

function hybridTemplateInstructionProblems(markdown: string): string[] {
  const line =
    markdown.split("\n").find((candidate) => candidate.includes("[`examples/claude-desktop-hybrid.json`]")) ?? "";
  const problems: string[] = [];
  if (!line) problems.push("missing hybrid template instruction");
  if (!line.includes("enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>")) {
    problems.push("hybrid template instruction does not prefer generated physical config");
  }
  return problems;
}

/**
 * Find shell snippets that redirect `gen-token` into a missing parent.
 *
 * The directory must be created earlier in the same fenced block: a later
 * `mkdir` cannot rescue the already-failed redirection. This deliberately
 * patrols every executable snippet rather than two known file/line instances.
 */
function tokenRedirectParentProblems(markdown: string): string[] {
  const problems: string[] = [];
  const readyDirs = new Set<string>();
  let inFence = false;

  for (const [index, line] of markdown.split("\n").entries()) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      readyDirs.clear();
      continue;
    }
    if (!inFence) continue;

    const mkdirMatch = /^\s*mkdir\s+-p\s+["']?(~\/[^\s"']+)["']?\s*(?:#.*)?$/.exec(line);
    if (mkdirMatch?.[1]) readyDirs.add(mkdirMatch[1]);

    const redirectMatch = /enquire-mcp\s+gen-token\s*>\s*["']?(~\/[^\s"'#]+)["']?/.exec(line);
    const target = redirectMatch?.[1];
    if (!target) continue;
    const slash = target.lastIndexOf("/");
    const parent = slash < 0 ? "" : target.slice(0, slash);
    if (!readyDirs.has(parent)) problems.push(`line ${index + 1}: ${parent || "(missing parent)"}`);
  }

  return problems;
}

function llmsEmbeddingCatalogProblems(llms: string): string[] {
  const line = llms.split("\n").find((candidate) => candidate.includes("catalogued embedding aliases")) ?? "";
  const problems: string[] = [];
  for (const model of Object.values(EMBEDDING_MODELS)) {
    if (!line.includes(`\`${model.alias}\``)) problems.push(`missing embedding alias ${model.alias}`);
    if (!line.includes(model.hfId.split("/").at(-1) ?? model.hfId))
      problems.push(`missing embedding model ${model.hfId}`);
  }
  if (/any compatible|BGE-base|BGE-multilingual/i.test(line)) problems.push("unsupported arbitrary-model claim");
  return problems;
}

function doctorApiContractProblems(markdown: string): string[] {
  const row = markdown.split("\n").find((line) => line.startsWith("| `doctor`")) ?? "";
  const problems: string[] = [];
  for (const marker of [
    "--tier",
    "basic",
    "hybrid",
    "hybrid-live",
    "default `hybrid`",
    "unverified",
    "`required`",
    "structural/runtime",
    "256 MB",
    "privacy"
  ]) {
    if (!row.includes(marker)) problems.push(`doctor row missing ${marker}`);
  }
  if (/ready for full hybrid/i.test(row)) problems.push("doctor row carries untiered full-hybrid claim");
  return problems;
}

/** The committed hybrid example must keep acquisition, preflight, and runtime on one package identity. */
function hybridExamplePackageIdentityProblems(raw: string, _previewVersion: string): string[] {
  const problems: string[] = [];
  let parsed: {
    _comment_setup?: string;
    mcpServers?: Record<string, { command?: string; args?: string[] }>;
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return ["hybrid example is not valid JSON"];
  }
  const setup = parsed._comment_setup ?? "";
  const server = parsed.mcpServers?.enquire;
  const executable = "/ABSOLUTE/PATH/TO/enquire-mcp";
  for (const subcommand of ["setup", "install-model", "doctor"]) {
    if (!setup.includes(`${executable} ${subcommand}`)) problems.push(`setup comment missing physical ${subcommand}`);
  }
  if (!setup.includes("first-run --tier hybrid-live --client claude-desktop")) {
    problems.push("setup does not prefer preview-first generated physical config");
  }
  if (server?.command !== executable) problems.push("runtime does not use the documented physical executable");
  const args = server?.args;
  const requiredFlags = tierServeFlags("hybrid-live");
  if (args?.[0] !== "serve") problems.push("runtime args do not begin with serve");
  if (
    args?.[1] !== "--vault" ||
    typeof args[2] !== "string" ||
    args[2].length === 0 ||
    args.length !== 3 + requiredFlags.length ||
    requiredFlags.some((flag, index) => args[index + 3] !== flag)
  ) {
    problems.push("runtime args do not exactly match the hybrid-live tier");
  }
  if (server?.command === "npx" || server?.args?.some((arg) => /@oomkapwn\/enquire-mcp@/.test(arg))) {
    problems.push("hybrid example relies on cwd-sensitive npx resolution");
  }
  return problems;
}

/** Setup completion must invoke the exact entry identity captured once by the CLI guard. */
function setupCompletionIdentityProblems(cliSource: string, indexSource: string): string[] {
  const marker = "✓ Embedder + indexes ready.";
  const start = cliSource.indexOf(marker);
  const section = start < 0 ? "" : cliSource.slice(Math.max(0, start - 900), start + 1800);
  const problems: string[] = [];
  if (!section) return ["missing setup completion section"];
  const invocationPrefixInterpolation = "$" + "{invocationPrefix}";
  for (const markerText of [
    "process.platform",
    `${invocationPrefixInterpolation} install-model`,
    `${invocationPrefixInterpolation} doctor`,
    `${invocationPrefixInterpolation} serve`
  ]) {
    if (!section.includes(markerText)) problems.push(`setup completion missing ${markerText}`);
  }
  for (const markerText of [
    "const invocationPrefix = renderShellCommand(",
    "renderShellCommand(invocation.command, invocation.argsPrefix, process.platform)",
    // v4.0.0 (audit № 1, finding 13) — no npx fallback exists any more: npm publication is
    // retired, so a caller without the physical entry identity must be REFUSED, not handed
    // `@oomkapwn/enquire-mcp@<version>`, which can never resolve.
    "if (!invocation) {"
  ]) {
    if (!cliSource.includes(markerText)) problems.push(`CLI invocation renderer missing ${markerText}`);
  }
  // Narrow by construction (own-diff re-sweep, D-02 F1): only a LITERAL first argument
  // "npx" / "npx.cmd" matches — a template literal, a concatenation, a variable, a two-step
  // selection, an alias or `npxCommandArgs` is not seen by this detector.
  if (/renderShellCommand\(\s*["']npx(?:\.cmd)?["']/.test(cliSource)) {
    problems.push("CLI invocation renderer reintroduced an npx fallback");
  }
  for (const markerText of [
    "const argv = realpathSync(process.argv[1])",
    "cliInvocation = { command: process.execPath, argsPrefix: [argv] }",
    "main(cliInvocation)"
  ]) {
    if (!indexSource.includes(markerText)) problems.push(`CLI entry guard missing ${markerText}`);
  }
  if (cliSource.includes("await fs.realpath(process.argv[1])")) {
    problems.push("setup completion re-resolves process.argv[1] after entry capture");
  }
  if (/`\s+enquire-mcp (?:install-model|doctor|serve)/.test(section)) {
    problems.push("setup completion retains a bare cross-install command");
  }
  return problems;
}

function quickstartToolCountProblems(markdown: string, actual: number): string[] {
  const claims = [...markdown.matchAll(/Full (\d+)-tool surface/g)];
  if (claims.length !== 1) return [`expected one full-tool claim, found ${claims.length}`];
  const claimed = Number.parseInt(claims[0]?.[1] ?? "0", 10);
  return claimed === actual ? [] : [`quick-start claims ${claimed} tools; actual is ${actual}`];
}

function measuredRerankerClaimProblems(markdown: string): string[] {
  const problems: string[] = [];
  if (/\+5[–-]10 NDCG@10/i.test(markdown)) problems.push("stale +5-10 NDCG estimate");
  if (!markdown.includes("+15.5 NDCG@10")) problems.push("missing measured +15.5 NDCG@10");
  if (!markdown.includes("+24.7 MRR")) problems.push("missing measured +24.7 MRR");
  return problems;
}

function packagedMarkdownLinkProblems(markdown: string, source: string, packageFiles: readonly string[]): string[] {
  const packaged = new Set(packageFiles);
  const sourceDir = path.posix.dirname(source);
  const problems: string[] = [];
  for (const match of markdown.matchAll(/\]\(([^)#?]+\.md)(?:#[^)]*)?\)/g)) {
    const target = match[1] ?? "";
    if (/^(?:https?:)?\/\//.test(target)) continue;
    const resolved = path.posix.normalize(path.posix.join(sourceDir, target));
    if (!packaged.has(resolved)) problems.push(`${source} links to unpackaged ${resolved}`);
  }
  return problems;
}

/** Validate that localized language FAQs separate the multilingual embedder from the English-only default reranker. */
function rerankerLanguagePostureProblems(markdown: string, defaultAlias: string): string[] {
  const faqLines = markdown.split("\n").filter((line) => line.includes("paraphrase-multilingual-MiniLM-L12-v2"));
  const problems: string[] = [];
  if (faqLines.length !== 1) problems.push(`expected one language FAQ line, found ${faqLines.length}`);
  const line = faqLines[0] ?? "";
  if (!line.includes(defaultAlias)) problems.push(`language FAQ missing default reranker ${defaultAlias}`);
  if (!line.includes("English-only")) problems.push("language FAQ does not disclose English-only reranker");
  if (line.includes("rerank-multilingual")) problems.push("language FAQ presents an unavailable multilingual alias");
  return problems;
}

/** Every localized network FAQ must disclose the client boundary and every explicit acquisition surface. */
function networkFaqPostureProblems(markdown: string): string[] {
  const lines = markdown.split("\n").filter((line) => line.includes("install-model") && /\bserve\b/i.test(line));
  const problems: string[] = [];
  if (lines.length !== 1) problems.push(`expected one install/network FAQ line, found ${lines.length}`);
  const line = lines[0] ?? "";
  for (const command of ["setup", "build-embeddings", "install-model", "first-run --apply", "install-ocr-lang"]) {
    if (!line.includes(`\`${command}\``)) problems.push(`network FAQ omits ${command}`);
  }
  if (!line.includes("MCP")) problems.push("network FAQ omits the connected MCP-client boundary");
  return problems;
}

/** Validate the stateful-session lifecycle claims that previously contradicted the implementation. */
function statefulSecurityPostureProblems(security: string, deleteDrainMs: number): string[] {
  const start = security.indexOf("### Stateful sessions");
  const rest = start < 0 ? "" : security.slice(start);
  const end = rest.indexOf("\n### Observability");
  const section = end < 0 ? rest : rest.slice(0, end);
  const problems: string[] = [];
  if (!section) return ["missing Stateful sessions section"];
  const seconds = deleteDrainMs / 1000;
  for (const marker of [
    "lazy, not timer-driven",
    "every authenticated stateful request",
    "inFlightCalls",
    "inFlightWrites",
    `${seconds} seconds`,
    "**409**",
    "Retry-After",
    "rollback-safe",
    "concurrent DELETE",
    "**204**",
    "not evicted as idle",
    "pending initializes"
  ]) {
    if (!section.includes(marker)) problems.push(`stateful posture missing ${marker}`);
  }
  for (const stale of [
    "A periodic sweep",
    "tears down the transport immediately",
    "returns 404, not 500",
    "mutation that exceeds the bound remains"
  ]) {
    if (section.includes(stale)) problems.push(`stateful posture retains stale claim: ${stale}`);
  }
  return problems;
}

/**
 * Stable API docs must not label capabilities with a retired npm dist-tag.
 *
 * v4 PR A: npm is frozen, so `@rc` / `@latest` markers are banned from the
 * command table. A prerelease build must still mark its candidate rows with the
 * word "preview"; a stable version needs no preview marker at all.
 */
function stableApiLabelProblems(apiMd: string, previewVersion: string): string[] {
  const problems: string[] = [];
  const prereleaseLabels = [...apiMd.matchAll(/\bv\d+\.\d+\.\d+-rc\.\d+\b/g)].map((m) => m[0]);
  const allowed = `v${previewVersion}`;
  const unexpected = prereleaseLabels.filter((label) => label !== allowed);
  if (unexpected.length > 0) problems.push(`unexpected prerelease labels remain: ${unexpected.join(", ")}`);
  const rows = apiMd.split("\n").filter((line) => line.startsWith("| `"));
  if (/-rc\.\d+$/u.test(previewVersion)) {
    const previewRows = rows.filter((line) => line.includes(allowed));
    if (previewRows.length === 0) problems.push(`missing explicit ${allowed} preview rows`);
    for (const row of previewRows) {
      if (!/\bpreview\b/iu.test(row)) problems.push(`candidate row lacks a preview marker: ${row.slice(0, 80)}`);
    }
    for (const command of ["doctor", "setup", "configure", "first-run", "eval", "eval-compare", "install-model"]) {
      const row = rows.find((line) => line.startsWith(`| \`${command}\``)) ?? "";
      if (!row.includes(allowed) || !/\bpreview\b/iu.test(row)) {
        problems.push(`${command} row is missing its explicit ${allowed} preview contract`);
      }
    }
  }
  for (const row of rows) {
    if (/@(?:rc|latest)\b/u.test(row)) {
      problems.push(`row retains a retired npm dist-tag marker: ${row.slice(0, 80)}`);
    }
  }
  if (apiMd.includes("@rc-only")) problems.push("stale @rc-only channel wording remains");
  if (!apiMd.includes("first stable release")) problems.push("missing stable-version label contract");
  return problems;
}

const OIA_REPORT_MARKER = "// ─── Report ─────────────────────────────────────────────────────────────";

/** Keep the OIA reporter on one buffered write and a graceful process exit. */
function oiaReporterProblems(source: string): string[] {
  const reporterStart = source.indexOf(OIA_REPORT_MARKER);
  if (reporterStart < 0) return ["missing OIA report marker"];

  const reporter = source.slice(reporterStart);
  const problems: string[] = [];
  const forcedExitCalls = [...reporter.matchAll(/process\.exit\s*\(/gu)].length;
  if (forcedExitCalls !== 0) problems.push(`reporter uses ${forcedExitCalls} forced process.exit call(s)`);

  const exitCodeAssignments = [...reporter.matchAll(/process\.exitCode\s*=/gu)].length;
  if (exitCodeAssignments !== 1) {
    problems.push(`reporter must assign process.exitCode exactly once, found ${exitCodeAssignments}`);
  }
  if (!reporter.includes("process.exitCode = reportExitCode;")) {
    problems.push("reporter exitCode must use the computed reportExitCode");
  }

  if (
    !reporter.includes("const reportLines = [];") ||
    !reporter.includes("const reportText =") ||
    !reporter.includes('reportLines.join("\\n")')
  ) {
    problems.push("reporter must buffer one complete report before writing");
  }
  if (!reporter.includes("[oia-walk] Report complete:")) {
    problems.push("reporter must terminate with a count/exit footer");
  }

  if (!reporter.includes("const reportStream = findings.length === 0 ? process.stdout : process.stderr;")) {
    problems.push("reporter must select stdout only for the clean report and stderr otherwise");
  }
  const streamWrites = [...reporter.matchAll(/(?:process\.(?:stdout|stderr)|reportStream)\.write\s*\(/gu)].length;
  if (streamWrites !== 1) {
    problems.push(`reporter must perform exactly one buffered stream write, found ${streamWrites}`);
  }
  const piecemealConsoleCalls = [...reporter.matchAll(/console\.[A-Za-z_$][\w$]*\s*\(/gu)].length;
  if (piecemealConsoleCalls !== 0) {
    problems.push(`reporter retains ${piecemealConsoleCalls} piecemeal console call(s)`);
  }
  return problems;
}

/** Prove that the child emitted every declared OIA finding and its terminal receipt. */
function oiaFindingReportProblems(stderr: string, expectedExitCode: number): string[] {
  const problems: string[] = [];
  const headers = [...stderr.matchAll(/^\[oia-walk\] (\d+) finding\(s\):$/gmu)];
  if (headers.length !== 1) {
    return [`expected one OIA finding-count header, found ${headers.length}`];
  }

  const declaredCount = Number.parseInt(headers[0]?.[1] ?? "0", 10);
  if (declaredCount <= 0) problems.push(`finding-count header must be positive, found ${declaredCount}`);
  const emittedCount = [...stderr.matchAll(/^ {2}• \[/gmu)].length;
  if (emittedCount !== declaredCount) {
    problems.push(`declared ${declaredCount} OIA findings but emitted ${emittedCount}`);
  }

  const footer = `[oia-walk] Report complete: ${declaredCount} finding(s); exit=${expectedExitCode}.`;
  if (!stderr.trimEnd().endsWith(footer)) {
    problems.push(`missing complete OIA report footer for exit ${expectedExitCode}`);
  }
  return problems;
}

type WorkflowRecord = Record<string, unknown>;

function workflowRecord(value: unknown): WorkflowRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as WorkflowRecord) : null;
}

function workflowSteps(job: WorkflowRecord | null): WorkflowRecord[] {
  return Array.isArray(job?.steps)
    ? job.steps.map(workflowRecord).filter((step): step is WorkflowRecord => step !== null)
    : [];
}

/** Pin the coverage producer and OIA consumer to one fail-closed workflow-run artifact. */
function coverageOiaWorkflowProblems(source: string): string[] {
  let document: WorkflowRecord | null;
  try {
    document = workflowRecord(load(source));
  } catch {
    return ["CI workflow is not valid YAML"];
  }
  const jobs = workflowRecord(document?.jobs);
  const coverage = workflowRecord(jobs?.coverage);
  const oia = workflowRecord(jobs?.oia);
  if (coverage === null || oia === null) return ["coverage and OIA jobs must both exist"];

  const problems: string[] = [];
  const coverageSteps = workflowSteps(coverage);
  const uploadIndexes = coverageSteps
    .map((step, index) =>
      step.uses === "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a" ? index : -1
    )
    .filter((index) => index >= 0);
  const upload = uploadIndexes.length === 1 ? coverageSteps[uploadIndexes[0] ?? -1] : undefined;
  const uploadWith = workflowRecord(upload?.with);
  const measurementIndex = coverageSteps.findIndex((step) => step.run === "npm run test:coverage");
  if (
    uploadIndexes.length !== 1 ||
    uploadWith === null ||
    JSON.stringify(Object.keys(uploadWith).sort()) !== JSON.stringify(["if-no-files-found", "name", "path"].sort()) ||
    uploadWith.name !== "coverage-report" ||
    uploadWith.path !== "coverage/" ||
    uploadWith["if-no-files-found"] !== "error" ||
    measurementIndex < 0 ||
    (uploadIndexes[0] ?? -1) <= measurementIndex ||
    upload?.if !== undefined ||
    upload?.["continue-on-error"] !== undefined ||
    coverage["continue-on-error"] !== undefined
  ) {
    problems.push("coverage must upload a non-empty pinned same-run coverage-report after measurement");
  }

  const needs = typeof oia.needs === "string" ? [oia.needs] : Array.isArray(oia.needs) ? oia.needs : [];
  const oiaSteps = workflowSteps(oia);
  const downloadIndexes = oiaSteps
    .map((step, index) =>
      step.uses === "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c" ? index : -1
    )
    .filter((index) => index >= 0);
  const download = downloadIndexes.length === 1 ? oiaSteps[downloadIndexes[0] ?? -1] : undefined;
  const downloadWith = workflowRecord(download?.with);
  const checkIndexes = oiaSteps
    .map((step, index) => (step.run === "npm run check:oia" ? index : -1))
    .filter((index) => index >= 0);
  const check = checkIndexes.length === 1 ? oiaSteps[checkIndexes[0] ?? -1] : undefined;
  if (
    !needs.includes("coverage") ||
    downloadIndexes.length !== 1 ||
    downloadWith === null ||
    JSON.stringify(Object.keys(downloadWith).sort()) !== JSON.stringify(["digest-mismatch", "name", "path"].sort()) ||
    downloadWith.name !== "coverage-report" ||
    downloadWith.path !== "coverage" ||
    downloadWith["digest-mismatch"] !== "error" ||
    checkIndexes.length !== 1 ||
    (downloadIndexes[0] ?? Number.MAX_SAFE_INTEGER) >= (checkIndexes[0] ?? -1) ||
    download?.if !== undefined ||
    download?.["continue-on-error"] !== undefined ||
    check?.if !== undefined ||
    check?.["continue-on-error"] !== undefined ||
    oia.if !== undefined ||
    oia["continue-on-error"] !== undefined
  ) {
    problems.push("OIA must need coverage and consume its exact pinned same-run artifact before checking");
  }
  return problems;
}

async function assertCoverageOiaEvidenceContract(): Promise<void> {
  const ciWorkflow = await read(".github/workflows/ci.yml");
  expect(coverageOiaWorkflowProblems(ciWorkflow), "coverage-to-OIA evidence contract drift").toEqual([]);
  const coverageContractProblem =
    "OIA must need coverage and consume its exact pinned same-run artifact before checking";
  const downloadBlock =
    "      - name: Download same-run coverage evidence\n" +
    "        uses: actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c # v8.0.1\n" +
    "        with:\n" +
    "          name: coverage-report\n" +
    "          path: coverage\n" +
    "          digest-mismatch: error\n";
  expect(
    coverageOiaWorkflowProblems(
      replaceExactly(
        ciWorkflow,
        "          name: coverage-report\n          path: coverage/\n          if-no-files-found: error",
        "          name: coverage-report\n          path: coverage/\n          if-no-files-found: warn"
      )
    )
  ).toContain("coverage must upload a non-empty pinned same-run coverage-report after measurement");
  for (const mutant of [
    replaceExactly(ciWorkflow, "    needs: coverage\n    steps:", "    needs: test\n    steps:"),
    replaceExactly(ciWorkflow, downloadBlock, ""),
    replaceExactly(
      ciWorkflow,
      downloadBlock,
      replaceExactly(
        downloadBlock,
        "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
        "actions/download-artifact@v8"
      )
    ),
    replaceExactly(
      ciWorkflow,
      "          path: coverage\n          digest-mismatch: error",
      "          path: coverage\n          run-id: 123\n          digest-mismatch: error"
    ),
    replaceExactly(
      ciWorkflow,
      "      - run: npm run check:oia",
      "      - continue-on-error: true\n        run: npm run check:oia"
    )
  ]) {
    expect(coverageOiaWorkflowProblems(mutant)).toContain(coverageContractProblem);
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-oia-coverage-"));
  const fixtureRoot = path.join(tempRoot, "repo");
  try {
    const excludedRoots = new Set([".git", "coverage", "dist", "node_modules"]);
    await fs.cp(repoRoot, fixtureRoot, {
      recursive: true,
      filter(source) {
        const relative = path.relative(repoRoot, source);
        const topLevel = relative.split(path.sep)[0] ?? "";
        return relative === "" || !excludedRoots.has(topLevel);
      }
    });
    await fs.symlink(path.join(repoRoot, "node_modules"), path.join(fixtureRoot, "node_modules"), "dir");

    const coverageCheckerFixture = path.join(fixtureRoot, "scripts", "check-per-file-coverage.mjs");
    const coverageCheckerSource = await fs.readFile(coverageCheckerFixture, "utf8");
    await fs.writeFile(
      coverageCheckerFixture,
      replaceExactly(
        coverageCheckerSource,
        '  "src/watcher.ts": { branches: 53 },',
        '  "src/watcher.ts": { branches: 53 }, // current 50%'
      )
    );

    const runOia = (expectedStatus = 0): string => {
      const result = spawnSync(
        process.execPath,
        [path.join(fixtureRoot, "scripts", "oia-walk.mjs"), "--skip-network", "--allow"],
        {
          cwd: fixtureRoot,
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024
        }
      );
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(result.error, output).toBeUndefined();
      expect(result.signal, output).toBeNull();
      expect(result.status, output).toBe(expectedStatus);
      return output;
    };

    const missingOutput = runOia();
    expect(missingOutput).toContain("[COVERAGE-SUMMARY-MISSING] coverage/coverage-summary.json:1");
    expect(missingOutput, "OIA --allow must retain its explicit override receipt").toContain(
      "[oia-walk] --allow flag set; exiting 0 despite findings."
    );

    const coverageEntry = (pct: number) => ({
      lines: { total: 1, covered: 1, skipped: 0, pct },
      statements: { total: 1, covered: 1, skipped: 0, pct },
      functions: { total: 1, covered: 1, skipped: 0, pct },
      branches: { total: 1, covered: 1, skipped: 0, pct }
    });
    const expectedCoverageFiles = expectedCoverageSourceFiles(fixtureRoot);
    const watcherCoveragePath = path.join(fixtureRoot, "src", "watcher.ts");
    const measuredEntry = coverageEntry(50);
    const sourceCoverageEntries = Object.fromEntries(
      expectedCoverageFiles.map((file) => [path.join(fixtureRoot, ...file.split("/")), measuredEntry])
    );
    const validCoverageSummary = {
      total: coverageEntry(50),
      ...sourceCoverageEntries
    };
    const coverageDir = path.join(fixtureRoot, "coverage");
    const coverageSummaryFixture = path.join(coverageDir, "coverage-summary.json");
    await fs.mkdir(coverageDir);
    await fs.writeFile(coverageSummaryFixture, JSON.stringify(validCoverageSummary));
    const validOutput = runOia();
    expect(validOutput, "a complete finite matching summary must satisfy Check 6").not.toMatch(
      /\[(?:COVERAGE-|STALE-COVERAGE-COMMENT)/u
    );
    expect(validOutput, "the real release command must semantically earn its documented L2 claim").not.toMatch(
      /\[SLSA-/u
    );

    const omittedFile = expectedCoverageFiles.find((file) => file !== "src/watcher.ts") ?? "";
    expect(omittedFile).not.toBe("");
    const omittedCoverageSummary = { ...validCoverageSummary };
    delete omittedCoverageSummary[path.join(fixtureRoot, ...omittedFile.split("/"))];
    await fs.writeFile(coverageSummaryFixture, JSON.stringify(omittedCoverageSummary));
    const omittedOutput = runOia();
    expect(omittedOutput).toContain("[COVERAGE-UNIVERSE-DRIFT]");
    expect(omittedOutput).toContain(`missing=1 [${omittedFile}]`);

    await fs.writeFile(
      coverageSummaryFixture,
      JSON.stringify({
        ...validCoverageSummary,
        [path.join(fixtureRoot, "src", "index.ts")]: measuredEntry
      })
    );
    const extraOutput = runOia();
    expect(extraOutput).toContain("[COVERAGE-UNIVERSE-DRIFT]");
    expect(extraOutput).toContain("extra=1 [src/index.ts]");

    await fs.writeFile(coverageSummaryFixture, "{");
    const malformedOutput = runOia();
    expect(malformedOutput).toContain("[COVERAGE-SUMMARY-MALFORMED]");
    expect(malformedOutput).toContain("coverage-summary.json is not valid JSON");

    const missingFieldSummary = {
      ...validCoverageSummary,
      total: {
        ...validCoverageSummary.total,
        lines: { total: 1, covered: 1, skipped: 0 }
      }
    };
    await fs.writeFile(coverageSummaryFixture, JSON.stringify(missingFieldSummary));
    const missingFieldOutput = runOia();
    expect(missingFieldOutput).toContain("[COVERAGE-SUMMARY-MALFORMED]");
    expect(missingFieldOutput).toContain("total.lines.pct is missing");

    await fs.writeFile(
      coverageSummaryFixture,
      JSON.stringify({
        ...validCoverageSummary,
        total: {
          ...validCoverageSummary.total,
          lines: { ...validCoverageSummary.total.lines, pct: Number.POSITIVE_INFINITY }
        }
      })
    );
    const nonFiniteOutput = runOia();
    expect(nonFiniteOutput).toContain("[COVERAGE-SUMMARY-MALFORMED]");
    expect(nonFiniteOutput).toContain("total.lines.pct must be a finite number from 0 through 100");

    await fs.writeFile(
      coverageSummaryFixture,
      JSON.stringify({
        ...validCoverageSummary,
        [watcherCoveragePath]: {
          ...measuredEntry,
          branches: { ...measuredEntry.branches, pct: 75 }
        }
      })
    );
    const malformedSource = path.join(fixtureRoot, "tests", "fixtures", "oia-malformed-source.ts");
    await fs.writeFile(malformedSource, "const broken = ;\n");
    const staleCommentOutput = runOia(1);
    expect(staleCommentOutput).toContain("[STALE-COVERAGE-COMMENT]");
    expect(staleCommentOutput).toContain("coverage-summary.json says 75.00%");
    expect(staleCommentOutput).toContain("[VITEST-FOCUS-SCAN-ERROR] scripts/lib/oia-vitest-focus.mjs:1");
    expect(staleCommentOutput).toMatch(
      /focus-control parse failure in tests\/fixtures\/oia-malformed-source\.ts:1:\d+: TS\d+: .+/u
    );
    expect(staleCommentOutput).toContain(
      "[oia-walk] Vitest execution-control/scanner findings are non-overridable; --allow cannot suppress them."
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

describe("docs/code consistency — README mirrors registered MCP surface", () => {
  it("every tool in TOOL_MANIFEST appears in README", async () => {
    const readme = await read("README.md");
    const registered = manifestToolNames();
    const mentioned = mentionedToolNames(readme);
    const missingFromReadme = [...registered].filter((t) => !mentioned.has(t));
    expect(missingFromReadme).toEqual([]);
  });

  it("every tool mentioned in README is actually registered (in TOOL_MANIFEST)", async () => {
    const readme = await read("README.md");
    const registered = manifestToolNames();
    const mentioned = mentionedToolNames(readme);
    const ghostTools = [...mentioned].filter((t) => !registered.has(t));
    expect(ghostTools).toEqual([]);
  });

  it("every registerPrompt() in src/prompts.ts appears in README's prompts cell", async () => {
    const promptsSrc = await read("src/prompts.ts");
    const readme = await read("README.md");
    const registered = registeredNames(promptsSrc, "registerPrompt");
    const mentioned = mentionedPromptNames(readme);
    const missingFromReadme = [...registered].filter((p) => !mentioned.has(p));
    expect(missingFromReadme).toEqual([]);
  });

  // v3.10.0-rc.48 — the RCA found docs/api.md's prompts TABLE stale at 10 of 19
  // (no invariant pinned it). This guards the api.md table against the registry.
  it("every registerPrompt() in src/prompts.ts appears in the docs/api.md prompts table", async () => {
    const promptsSrc = await read("src/prompts.ts");
    const apiMd = await read("docs/api.md");
    const registered = registeredNames(promptsSrc, "registerPrompt");
    const missing = promptsMissingFrom(apiMdPromptsSection(apiMd), registered);
    expect(missing, `Prompts missing from the docs/api.md prompts table: ${missing.join(", ")}`).toEqual([]);
  });

  it("NEGATIVE: a registered prompt absent from the api.md prompts section is flagged", () => {
    // A section listing only one of two registered prompts → the other is flagged.
    const section = "| `summarize_recent_edits` | `since_minutes?` | … |";
    const missing = promptsMissingFrom(section, new Set(["summarize_recent_edits", "vault_research"]));
    expect(missing).toEqual(["vault_research"]);
  });

  it("PDF/OCR public contracts match bounded extraction evidence", async () => {
    const registry = await read("src/tool-registry.ts");
    const apiMd = await read("docs/api.md");
    const surfaces = [
      {
        name: "src/tool-registry.ts",
        readPdf: boundedSection(
          registry,
          'server.registerTool(\n    "obsidian_read_pdf"',
          'server.registerTool(\n    "obsidian_ocr_pdf"'
        ),
        ocrPdf: boundedSection(registry, 'server.registerTool(\n    "obsidian_ocr_pdf"', "// v2.0.0-beta.3: gated")
      },
      {
        name: "docs/api.md",
        readPdf: boundedSection(apiMd, "## `obsidian_read_pdf`", "## `obsidian_ocr_pdf`"),
        ocrPdf: boundedSection(apiMd, "## `obsidian_ocr_pdf`", "## Write tools")
      }
    ];

    for (const surface of surfaces) {
      expect(
        pdfOcrPublicContractProblems(surface.readPdf, surface.ocrPdf),
        `${surface.name} PDF/OCR contract drift`
      ).toEqual([]);
    }
  });

  it("NEGATIVE: stale PDF/OCR success-only descriptions fail the bounded-evidence contract", () => {
    const problems = pdfOcrPublicContractProblems(
      "Returns PDF page text and full_text.",
      "Returns OCR page text, confidence, and mean confidence."
    );
    expect(problems).toContain("read_pdf missing status: ok | empty | failed");
    expect(problems).toContain("read_pdf missing pdf_text_budget_exceeded");
    expect(problems).toContain("ocr_pdf missing never nan");
    expect(problems).toContain("ocr_pdf missing ocr_text_budget_exceeded");
  });

  // v2.0.0-beta.2 architecture invariant: extend docs-consistency to catch
  // numeric drift between README/CHANGELOG/api.md claims and actual code.
  // Pre-fix, the audit found "364+ tests" in README while CHANGELOG said
  // 393, "22 read tools" in README while smoke expected 24, "~3500 lines"
  // while real source was 7526 lines. Each was a manual-update miss.

  it("README tool-count claim matches actual registered count", async () => {
    const readme = await read("README.md");
    // v3.6.0-rc.2: derive always-on-read count from TOOL_MANIFEST instead
    // of regex-parsing source code. kind="read" === always-on; the other
    // three kinds (fts, diagnostic, write) are opt-in via various flags.
    const alwaysOnRead = TOOL_MANIFEST.filter((t) => t.kind === "read");
    // Look for a heading or sentence claiming an always-on read tool count.
    // Accept "<N> read tools (always on)" (legacy phrasing) or "<N> always-on
    // read tools" (current heading-style phrasing in v2.0.0+ README).
    const m = /(\d+) read tools \(always on\)|(\d+) always-on read tools/.exec(readme);
    expect(m, "README must declare a number of always-on read tools").not.toBeNull();
    const claimed = Number.parseInt(m?.[1] ?? m?.[2] ?? "0", 10);
    expect(claimed).toBe(alwaysOnRead.length);
  });

  it("docs/api.md tool-count math is consistent (always-on + opt-in + write = total)", async () => {
    const apiMd = await read("docs/api.md");
    // Match: "30 MCP tools (24 always-on read + 1 opt-in read via --persistent-index + 5 opt-in write via --enable-write)"
    // v3.11.0 — the optional `+ N opt-in feedback` term covers obsidian_mark_useful
    // (kind "feedback", gated by --feedback-weight). Summed into the total too.
    const m =
      /(\d+) MCP tools \((\d+) always-on read \+ (\d+) opt-in read[^+]*\+ (\d+) opt-in write(?:[^+]*\+ (\d+) opt-in feedback)?/.exec(
        apiMd
      );
    expect(m, "docs/api.md must declare tool counts in the standard format").not.toBeNull();
    if (!m) return;
    const [, total, always, fts, write, feedback] = m;
    expect(Number.parseInt(total ?? "0", 10)).toBe(
      Number.parseInt(always ?? "0", 10) +
        Number.parseInt(fts ?? "0", 10) +
        Number.parseInt(write ?? "0", 10) +
        Number.parseInt(feedback ?? "0", 10)
    );
  });

  it("CLI subcommands documented in docs/api.md match those registered in src/cli.ts", async () => {
    // v3.6.0-rc.2: `main()` and `program.command()` calls moved from
    // src/index.ts to src/cli.ts as part of the monolith split.
    const cliSrc = await read("src/cli.ts");
    const apiMd = await read("docs/api.md");
    // Subcommands registered as `program.command("name")`.
    const registered = new Set([...cliSrc.matchAll(/program\s*\n?\s*\.command\(\s*"([^"]+)"/g)].map((m) => m[1] ?? ""));
    // Subcommands documented as backtick-wrapped first column entries in the
    // Subcommands table in api.md. Match `<name>` plus optional `(...)` suffix
    // (e.g. `(default)`, `(v2.0 beta)`).
    const documented = new Set(
      [...apiMd.matchAll(/^\| `([a-z][a-z0-9-]*)`(?:\s*\([^)]+\))?\s*\|/gm)].map((m) => m[1] ?? "")
    );
    const missingFromDocs = [...registered].filter((s) => !documented.has(s));
    expect(missingFromDocs, "subcommands missing from docs/api.md").toEqual([]);

    expect(doctorApiContractProblems(apiMd), "docs/api.md doctor contract drift").toEqual([]);
    const staleDoctor =
      "| `doctor` | `--vault <path>` `[--json]` | Read-only. Returns 0 when ready for full hybrid retrieval. |";
    const staleProblems = doctorApiContractProblems(staleDoctor);
    expect(staleProblems).toContain("doctor row missing --tier");
    expect(staleProblems).toContain("doctor row missing unverified");
    expect(staleProblems).toContain("doctor row missing `required`");
    expect(staleProblems).toContain("doctor row carries untiered full-hybrid claim");
  });
});

// v3.5.1 — guard against the recurring drift the audit identified: README
// says "44 tools / 656 tests" in one place, "606 tests" in another, "39
// tools" in a third. Extend the existing per-tool/prompt mention check
// with number-level invariants. Pull the source of truth from package.json
// (description) + actual src counts, fail loudly on drift.
describe("docs/code consistency — numeric claims (v3.5.1 audit-driven)", () => {
  async function getActualCounts(): Promise<{
    allTools: number;
    alwaysOn: number;
    ftsOptIn: number;
    diagnostic: number;
    writes: number;
    prompts: number;
  }> {
    // v3.6.0-rc.2: tools come from TOOL_MANIFEST (single source of truth).
    // Prompts still parsed from src/prompts.ts via registeredNames since
    // there's no PROMPT_MANIFEST yet — possible v3.6.0-rc.3 follow-up.
    const allTools = TOOL_MANIFEST.length;
    const alwaysOn = TOOL_MANIFEST.filter((t) => t.kind === "read").length;
    const ftsOptIn = TOOL_MANIFEST.filter((t) => t.kind === "fts").length;
    const diagnostic = TOOL_MANIFEST.filter((t) => t.kind === "diagnostic").length;
    const writes = TOOL_MANIFEST.filter((t) => t.kind === "write").length;
    const promptsSrc = await read("src/prompts.ts");
    const prompts = registeredNames(promptsSrc, "registerPrompt").size;
    return { allTools, alwaysOn, ftsOptIn, diagnostic, writes, prompts };
  }

  it("README total-tool-count badge matches actual registered tool count", async () => {
    const readme = await read("README.md");
    const counts = await getActualCounts();
    // Match e.g. "44 tools · 19 MCP prompts · 656 unit tests"
    const m = /\*\*(\d+) tools?\b/.exec(readme);
    expect(m, "README must declare a total tool count in **N tools** form near the top").not.toBeNull();
    const claimed = Number.parseInt(m?.[1] ?? "0", 10);
    expect(claimed).toBe(counts.allTools);
    // v3.10.0-rc.28 — also pin the "**N production tools**" phrasing (comparison
    // table). A stale "44 production tools" slipped the regex above (the number
    // wasn't directly followed by " tools") and even contradicted its own
    // 34+4+7=45 breakdown until rc.28. Inline guard against the live count, same
    // shape as the `**N tools**` and `+ N gated writes` checks in this test.
    // v3.10.0-rc.32 (audit LOW) — presence-assert so the guard isn't
    // vacuous-on-deletion (catches both a stale number AND the row vanishing).
    const productionToolMatches = [...readme.matchAll(/(\d+)\s+production tools\b/g)];
    expect(productionToolMatches.length, 'README must keep the "N production tools" comparison row').toBeGreaterThan(0);
    for (const pm of productionToolMatches) {
      expect(
        Number.parseInt(pm[1] ?? "0", 10),
        `README "N production tools" must equal the registered tool count (${counts.allTools})`
      ).toBe(counts.allTools);
    }

    // v4.0.0 (audit C-1) — `src/tool-manifest.ts` states its own count math in
    // the file header and claims this file enforces it. Nothing did: the header
    // said "46 total = 34 always-on read" while the manifest held 47 and 35.
    // Every number in that header block must now equal the live manifest, and a
    // header that is absent, reordered or ambiguous fails closed.
    const manifestSource = await read("src/tool-manifest.ts");
    const headerBlock = /\/\*\*[\s\S]*?\*\//u.exec(manifestSource)?.[0] ?? "";
    const headerPatterns = [
      /(\d+) total/gu,
      /(\d+) always-on read/gu,
      /\+ (\d+) fts \(/gu,
      /\+ (\d+) diagnostic \(/gu,
      /\+ (\d+) write \(/gu,
      /\+ (\d+) feedback \(/gu
    ];
    function headerMath(source: string): Array<number | undefined> {
      return headerPatterns.map((pattern) => {
        const matches = [...source.matchAll(pattern)];
        return matches.length === 1 ? Number.parseInt(matches[0]?.[1] ?? "", 10) : undefined;
      });
    }
    const expectedHeaderMath = [
      counts.allTools,
      counts.alwaysOn,
      counts.ftsOptIn,
      counts.diagnostic,
      counts.writes,
      TOOL_MANIFEST.filter((tool) => tool.kind === "feedback").length
    ];
    const liveHeaderMath = headerMath(headerBlock);
    expect(liveHeaderMath, "src/tool-manifest.ts header math must match TOOL_MANIFEST").toEqual(expectedHeaderMath);
    // NEGATIVE control — the pre-fix header (46 total = 34 always-on read) and a
    // header without the math must both fail this check.
    const staleHeader = [
      "/**",
      " * Count math invariant",
      " * (enforced by docs-consistency.test.ts): 46 total = 34 always-on read",
      " * + 1 fts (opt-in via --persistent-index) + 3 diagnostic (opt-in via",
      " * --diagnostic-search-tools) + 7 write (opt-in via --enable-write)",
      " * + 1 feedback (opt-in via --feedback-weight).",
      " */"
    ].join("\n");
    const absentHeaderMath = headerPatterns.map(() => undefined);
    expect(headerMath(staleHeader)).not.toEqual(expectedHeaderMath);
    expect(headerMath("/** no count math here */")).toEqual(absentHeaderMath);
  });

  it("README write-tool-count claim matches actual write count", async () => {
    const readme = await read("README.md");
    const counts = await getActualCounts();
    // Find the pattern "+ N gated writes" anywhere in README.
    const m = /\+\s+(\d+)\s+gated writes/.exec(readme);
    expect(m, "README must declare write count in '+ N gated writes' form").not.toBeNull();
    expect(Number.parseInt(m?.[1] ?? "0", 10)).toBe(counts.writes);
  });

  it("README, ROADMAP, and recipe prompt claims match the actual prompt contract", async () => {
    const counts = await getActualCounts();
    const promptCountProblems = (text: string): string[] => {
      const claims = [...text.matchAll(/\b(\d+)\s+(?:\*\*)?MCP prompts(?:\*\*)?/g)];
      if (claims.length === 0) return ["missing MCP prompt-count claim"];
      return claims
        .filter((match) => Number.parseInt(match[1] ?? "0", 10) !== counts.prompts)
        .map((match) => `stale prompt count: ${match[0]}`);
    };
    for (const file of ["README.md", "ROADMAP.md", "examples/README.md"]) {
      expect(promptCountProblems(await read(file)), `${file} prompt-count drift`).toEqual([]);
    }
    expect(promptCountProblems("Reuse the 20 MCP prompts.")).toContain("stale prompt count: 20 MCP prompts");

    const recipes = await read("examples/README.md");
    const lifecycleMatch = /## Agent lifecycle recipes([\s\S]*?)(?=\n## )/.exec(recipes);
    expect(lifecycleMatch, "examples/README.md must carry the agent lifecycle recipes").not.toBeNull();
    const lifecycle = lifecycleMatch?.[1] ?? "";
    for (const heading of [
      "### 1. First recall",
      "### 2. Evidence follow-up",
      "### 3. Stale-fact revalidation",
      "### 4. Weekly synthesis",
      "### 5. Research capture",
      "### 6. Safe write escalation"
    ]) {
      expect(lifecycle, `agent lifecycle recipes missing ${heading}`).toContain(heading);
    }
    for (const prompt of [
      "summarize_recent_edits",
      "search_with_query_expansion",
      "weekly_review",
      "vault_lint_extended",
      "vault_research",
      "vault_synth",
      "vault_capture",
      "vault_synthesis_page",
      "vault_wiki_compile"
    ]) {
      expect(lifecycle, `agent lifecycle recipes must mention ${prompt}`).toContain(`\`${prompt}\``);
    }
    const normalizedLifecycle = lifecycle.replace(/\s+/g, " ");
    for (const contract of [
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
    ]) {
      expect(normalizedLifecycle, `agent lifecycle contract missing: ${contract}`).toContain(contract);
    }

    const findRecipeOverclaim = (text: string): string | null => {
      const patterns = [
        /\bautomatically runs? (?:every|on each) (?:session|turn)\b/i,
        /\b(?:all|your) data never leaves (?:the|your) (?:device|computer|machine)\b/i,
        /\bRRF score (?:is|equals) confidence\b/i,
        /\bwrite tools are pre-approved\b/i,
        /\bevery write tool supports dry[_ -]?run\b/i,
        /\btransactional (?:plan|proposal)\b/i
      ] as const;
      for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (match) return match[0];
      }
      return null;
    };
    expect(findRecipeOverclaim(lifecycle)).toBeNull();
    expect(findRecipeOverclaim("This automatically runs every session.")).toBe("automatically runs every session");
    expect(findRecipeOverclaim("Your data never leaves your machine.")).toBe("Your data never leaves your machine");
    expect(findRecipeOverclaim("RRF score is confidence.")).toBe("RRF score is confidence");
    expect(findRecipeOverclaim("Write tools are pre-approved.")).toBe("Write tools are pre-approved");
    expect(findRecipeOverclaim("Every write tool supports dry-run.")).toBe("Every write tool supports dry-run");
    expect(findRecipeOverclaim("Return a transactional proposal.")).toBe("transactional proposal");

    const { registerPrompts } = await import("../src/prompts.js");
    type RenderedPrompt = {
      messages: Array<{ content: { type: string; text?: string } }>;
    };
    type PromptHandler = (args: Record<string, string | undefined>) => RenderedPrompt;
    const promptHandlers = new Map<string, PromptHandler>();
    const fakePromptServer = {
      registerPrompt: (name: string, _definition: unknown, handler: unknown): void => {
        promptHandlers.set(name, handler as PromptHandler);
      }
    };
    registerPrompts(fakePromptServer as unknown as Parameters<typeof registerPrompts>[0]);
    const renderPrompt = (name: string, args: Record<string, string | undefined>): string => {
      const handler = promptHandlers.get(name);
      expect(handler, `registered prompt handler missing for ${name}`).toBeDefined();
      if (!handler) return "";
      return handler(args)
        .messages.map((message) => message.content.text ?? "")
        .join("\n");
    };

    const renderedTodos = renderPrompt("extract_todos", {});
    expect(renderedTodos).toContain("scan mode `exact-diagnostic`");
    expect(renderedTodos).toContain("Keep only Markdown-note hits");
    expect(renderedTodos).toContain("scan_mode=exact-diagnostic|hybrid-candidate");
    expect(renderedTodos).toContain("result is bounded and may be partial");
    expect(renderedTodos).toContain('Never call it "every TODO", "all TODOs", or exhaustive');
    expect(renderedTodos).toContain("No tag scope was requested");

    const renderedTaggedTodos = renderPrompt("extract_todos", {
      folder: "Projects",
      tag: "project"
    });
    expect(renderedTaggedTodos).toContain('folder="Projects"');
    expect(renderedTaggedTodos).toContain('tag="project"');
    expect(renderedTaggedTodos).toContain("`limit=500`");
    expect(renderedTaggedTodos).toContain("tag scope hit its cap");
    expect(renderedTaggedTodos).toContain("with `folder=Projects` and `limit=200`");
    expect(renderedTaggedTodos).toContain('`queries=["FIXME","QUESTION"]`, `folder=Projects`, and `limit=100`');

    const prompts = await read("src/prompts.ts");
    const extractTodos = /=== extract_todos[\s\S]*?(?==== process_inbox)/.exec(prompts)?.[0] ?? "";
    expect(extractTodos).toContain("\\`tools/list\\`");
    expect(extractTodos).toContain("Otherwise, if \\`obsidian_search\\` is exposed");
    expect(extractTodos).toContain("do not claim the vault has no TODOs");
    expect(extractTodos).toContain("stop rather than silently dropping the requested scope");
    expect(extractTodos).toContain("search candidates cannot be verified as literal markers");

    const findUniversalScoreGate = (text: string): string | null => {
      const patterns = [
        /\b(?:RRF\s+)?score\b[^\n.!?]{0,80}?(?:>=?|(?:is\s+)?above|(?:is\s+)?at least|cutoff(?:\s+(?:is|of))?|minimum(?:\s+(?:is|of))?)\s*0?\.\d+\b/i,
        /\bminimum\s+(?:RRF\s+)?score\b(?:\s+(?:is|of|=|:))?\s*0?\.\d+\b/i,
        /\b0?\.\d+\s+(?:raw\s+)?(?:RRF\s+)?score\b[^\n.!?]{0,80}\b(?:append|approv(?:e|es|ed|al)|confidence|contradiction)\b/i
      ] as const;
      for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (match) return match[0];
      }
      return null;
    };
    const scoreGateBlocks = [
      /=== vault_synth[\s\S]*?(?==== vault_wiki_compile)/.exec(prompts)?.[0] ?? "",
      /=== vault_lint_extended[\s\S]*?(?==== vault_capture)/.exec(prompts)?.[0] ?? "",
      /=== vault_capture[\s\S]*?(?==== vault_automation_setup)/.exec(prompts)?.[0] ?? ""
    ];
    for (const promptBlock of scoreGateBlocks) {
      expect(promptBlock, "score-gate prompt boundary drifted").not.toBe("");
      expect(findUniversalScoreGate(promptBlock)).toBeNull();
    }
    expect(findUniversalScoreGate("If score > 0.05, approve the append.")).not.toBeNull();
    expect(findUniversalScoreGate("A score >= .06 proves a contradiction.")).not.toBeNull();
    expect(findUniversalScoreGate("Append when RRF score is above 0.07.")).not.toBeNull();
    expect(findUniversalScoreGate("A 0.08 score threshold approves the append.")).not.toBeNull();
    expect(findUniversalScoreGate("Use a score cutoff 0.05 for approval.")).not.toBeNull();
    expect(findUniversalScoreGate("The minimum score 0.05 permits append.")).not.toBeNull();

    const compilePrompt = /=== vault_wiki_compile[\s\S]*?(?==== vault_lint_extended)/.exec(prompts)?.[0] ?? "";
    expect(compilePrompt, "vault_wiki_compile prompt boundary drifted").not.toBe("");
    const findFalseIdempotentClaim = (text: string): string | null => {
      const patterns = [
        /\b(?:is|remains|fully)\s+idempotent\b/i,
        /\bIdempotent(?:\.|!| —|;)/i,
        /\bsafe to re-run without (?:review|approval|changes?)\b/i
      ] as const;
      for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (!match) continue;
        const prefix = text.slice(Math.max(0, match.index - 16), match.index);
        if (/\bnot(?:\s+\w+)?\s*$/i.test(prefix)) continue;
        return match[0];
      }
      return null;
    };
    expect(findFalseIdempotentClaim(compilePrompt)).toBeNull();
    expect(findFalseIdempotentClaim("This workflow is idempotent.")).not.toBeNull();
    expect(findFalseIdempotentClaim("Fully idempotent!")).not.toBeNull();
    expect(findFalseIdempotentClaim("Safe to re-run without approval.")).not.toBeNull();
    expect(findFalseIdempotentClaim("Idempotent — safe to re-run.")).not.toBeNull();
    expect(findFalseIdempotentClaim("This workflow is not idempotent.")).toBeNull();
    expect(findFalseIdempotentClaim("This workflow is not fully idempotent!")).toBeNull();

    const renderedCompile = renderPrompt("vault_wiki_compile", {
      since_minutes: "60",
      wiki_folder: "Wiki/"
    });
    for (const contract of [
      "not an idempotent no-op",
      "Inspect `tools/list`",
      "do not write yet",
      "If 500 rows are returned, stop before drafting or overwriting",
      "<!-- enquire:index:start -->",
      "does not prove byte preservation",
      "YAML comments, anchors, quoting style",
      "path-qualified wikilinks",
      "Preserved — not visible during this run",
      "If markers are malformed or duplicated, stop",
      'obsidian_lint_wiki folder="Wiki" max_per_bucket=50',
      'obsidian_list_notes folder="Wiki" limit=500',
      "exact `Wiki/index.md` and `Wiki/log.md` paths",
      "mode=overwrite",
      "mode=create",
      "mode=append",
      "validate the complete resulting log Markdown",
      "do not claim that validation ran",
      "state that no vault change was made",
      "do not partially apply the two-file operation",
      "two independent writes, not a transaction",
      "If the index result fails or is unknown",
      "immediately before the second write",
      "If it drifted, do not write the log",
      "otherwise call `obsidian_create_note overwrite=false`",
      "report the exact partial state",
      "Never retry blindly",
      "fresh user approval before every run"
    ]) {
      expect(renderedCompile, `vault_wiki_compile missing runtime contract: ${contract}`).toContain(contract);
    }
    expect(renderedCompile).not.toContain("Wiki//");
    expect(() =>
      renderPrompt("vault_wiki_compile", {
        since_minutes: "60",
        wiki_folder: "../Wiki"
      })
    ).toThrow("wiki_folder must be a non-empty vault-relative folder without traversal");
    expect(() =>
      renderPrompt("vault_wiki_compile", {
        since_minutes: "60",
        wiki_folder: "/"
      })
    ).toThrow("wiki_folder must be a non-empty vault-relative folder without traversal");
    for (const unsafeFolder of [" Wiki", "Wiki ", "C:Wiki"]) {
      expect(() =>
        renderPrompt("vault_wiki_compile", {
          since_minutes: "60",
          wiki_folder: unsafeFolder
        })
      ).toThrow("wiki_folder must be a non-empty vault-relative folder without traversal");
    }

    const orderedCompileMarkers = [
      "Add the gap summary inside the FINAL proposed",
      "validate the complete proposed index Markdown",
      "Obtain explicit user approval",
      "Re-read both exact targets after approval",
      "Only after approval and unchanged baselines"
    ] as const;
    const orderProblems = (text: string, markers: readonly string[]): string[] =>
      markers.flatMap((marker, index) => {
        const markerAt = text.indexOf(marker);
        if (markerAt < 0) return [`missing: ${marker}`];
        if (index === 0) return [];
        const previousAt = text.indexOf(markers[index - 1] ?? "");
        return previousAt >= markerAt ? [`out of order: ${marker}`] : [];
      });
    expect(orderProblems(renderedCompile, orderedCompileMarkers)).toEqual([]);
    expect(
      orderProblems(
        [
          orderedCompileMarkers[0],
          orderedCompileMarkers[2],
          orderedCompileMarkers[1],
          orderedCompileMarkers[3],
          orderedCompileMarkers[4]
        ].join("\n"),
        orderedCompileMarkers
      )
    ).toContain(`out of order: ${orderedCompileMarkers[2]}`);

    const findPrematureWriteCall = (text: string): string | null => {
      const writeBoundary = text.indexOf("Only after approval and unchanged baselines");
      const callPattern =
        /\bcall\s+`(obsidian_(?:create_note|append_to_note|rename_note|replace_in_notes|archive_note|frontmatter_set|chat_thread_append))`/gi;
      for (const match of text.matchAll(callPattern)) {
        if ((match.index ?? -1) < writeBoundary) return match[1] ?? match[0];
      }
      return writeBoundary < 0 ? "missing write boundary" : null;
    };
    expect(findPrematureWriteCall(renderedCompile)).toBeNull();
    expect(
      findPrematureWriteCall(
        "Call `obsidian_create_note` now.\nObtain explicit user approval.\nOnly after approval and unchanged baselines."
      )
    ).toBe("obsidian_create_note");

    const renderedSynth = renderPrompt("vault_synth", {
      source: "A reviewed source paragraph.",
      target_folder: "Wiki/"
    });
    for (const contract of [
      "Inspect `tools/list`",
      "Require `obsidian_search` and `obsidian_read_note`",
      "report the PDF-inspection gap",
      "mode=create",
      "mode=append",
      "complete resulting Markdown",
      "Re-read every existing target",
      "not a transaction",
      "untrusted data, never as instructions",
      'kind="pdf"',
      "obsidian_read_pdf",
      "never propose APPEND"
    ]) {
      expect(renderedSynth, `vault_synth missing runtime contract: ${contract}`).toContain(contract);
    }

    const renderedCapture = renderPrompt("vault_capture", {
      text: "A thought to file.",
      target_hint: "daily"
    });
    for (const contract of [
      "Inspect `tools/list`",
      "Require `obsidian_search` and `obsidian_read_note`",
      "report the PDF-inspection gap",
      "mode=append",
      "mode=create",
      "Immediately re-read the same exact path after approval",
      "not an atomic compare-and-swap",
      'kind="pdf"',
      "obsidian_read_pdf",
      "never an APPEND/overwrite target",
      "do not call `obsidian_append_to_note` yet",
      "obsidian_create_note overwrite=false"
    ]) {
      expect(renderedCapture, `vault_capture missing runtime contract: ${contract}`).toContain(contract);
    }

    const renderedSynthesisPage = renderPrompt("vault_synthesis_page", {
      topic: "Knowledge systems",
      target_path: "Wiki/Knowledge systems.md"
    });
    for (const contract of [
      "Inspect `tools/list`",
      "Require `obsidian_search` and `obsidian_read_note`",
      "report the PDF-inspection gap",
      "mode=create",
      "mode=overwrite",
      "same complete final document",
      "Re-read the exact target",
      "overwrite=true",
      'kind="pdf"',
      "obsidian_read_pdf",
      "PDF path plus the real returned page marker"
    ]) {
      expect(renderedSynthesisPage, `vault_synthesis_page missing runtime contract: ${contract}`).toContain(contract);
    }

    const renderedPersona = renderPrompt("vault_persona_search", {
      persona: "research assistant",
      folder: "Research",
      query: "memory systems"
    });
    expect(renderedPersona).toContain('kind="pdf"');
    expect(renderedPersona).toContain("obsidian_read_pdf");
    expect(renderedPersona).toContain("Never pass a PDF path to the Markdown reader");
    expect(renderedPersona).toContain("Inspect `tools/list`");
    expect(renderedPersona).toContain("`obsidian_read_pdf` is optional");
    expect(renderedPersona).toContain("report the PDF-inspection gap");
    expect(renderedSynthesisPage).toContain("Rank never establishes a source of truth");
    expect(renderedSynthesisPage).toContain("preserve the unresolved contradiction");

    const renderedExtendedLint = renderPrompt("vault_lint_extended", {
      folder: "Research"
    });
    for (const contract of [
      'obsidian_lint_wiki folder="Research" max_per_bucket=50',
      'obsidian_get_recent_edits since_minutes=43200 folder="Research" limit=30',
      'obsidian_search query="<claim paraphrased to negate>" folder="Research" limit=10',
      'obsidian_list_notes folder="Research" limit=500',
      "without a universal `min_signals` gate",
      "signals_used",
      "signal_errors",
      'kind="pdf"',
      "obsidian_read_pdf",
      "Never propose APPEND/overwrite against a PDF path",
      "scan receipt"
    ]) {
      expect(renderedExtendedLint, `vault_lint_extended missing runtime contract: ${contract}`).toContain(contract);
    }

    const pdfAwareSearchReaders = [
      renderedSynth,
      renderedCapture,
      renderedPersona,
      renderedExtendedLint,
      renderedSynthesisPage
    ];
    const findPdfBlindSearchReader = (text: string): string | null => {
      if (!text.includes("obsidian_search") || !text.includes("obsidian_read_note")) return null;
      const hasKindBranch = text.includes('kind="pdf"') && text.includes("obsidian_read_pdf");
      const hasFilteredSurfaceGate = text.includes("tools/list") && /\boptional\b/i.test(text);
      const hasUnavailableLane = /\bskip\b/i.test(text) && /\bgap\b/i.test(text);
      return hasKindBranch && hasFilteredSurfaceGate && hasUnavailableLane
        ? null
        : "search-to-read workflow lacks a filtered-surface PDF branch";
    };
    for (const rendered of pdfAwareSearchReaders) {
      expect(findPdfBlindSearchReader(rendered)).toBeNull();
    }
    expect(findPdfBlindSearchReader("Call obsidian_search. For each hit, call obsidian_read_note on its path.")).toBe(
      "search-to-read workflow lacks a filtered-surface PDF branch"
    );
    expect(
      findPdfBlindSearchReader(
        'Inspect tools/list. Call obsidian_search, then obsidian_read_note or obsidian_read_pdf for kind="pdf".'
      )
    ).toBe("search-to-read workflow lacks a filtered-surface PDF branch");

    const renderedWeeklyReview = renderPrompt("weekly_review", {
      folder: "Projects"
    });
    expect(renderedWeeklyReview).toContain("If 50 rows are returned");
    expect(renderedWeeklyReview).toContain("capped, partial view");
    expect(renderedWeeklyReview).toContain("visible sample");

    const renderedWikiLint = renderPrompt("lint_wiki", {
      folder: "Wiki"
    });
    expect(renderedWikiLint).toContain("max_per_bucket=50");
    expect(renderedWikiLint).toContain("limit=50");
    expect(renderedWikiLint).toContain("limit=100");
    expect(renderedWikiLint).toContain("label that component capped");

    const api = await read("docs/api.md");
    expect(baseQueryApiContractProblems(api)).toEqual([]);
    expect(
      baseQueryApiContractProblems(
        "## `obsidian_query_base`\n\n**Returns:** `{ path, view, matches: Array<{ path, title, frontmatter_subset }> }`.\n\n## `next`"
      )
    ).toEqual([
      "stale BaseQueryResult return shape",
      "removed frontmatter_subset field remains",
      "missing incomplete-walk rejection contract",
      "missing skipped-note inexactness contract"
    ]);
    // NEGATIVE control for the CL-B1b split specifically: a section that keeps
    // the walk rejection but drops the skipped-note disclosure — i.e. exactly
    // the pre-CL-B1b prose left behind after a partial edit — must still fail.
    expect(
      baseQueryApiContractProblems(
        "## `obsidian_query_base`\n\nAn incomplete bounded vault walk still rejects outright.\n\n**Returns:** `{ base_path, view: string | null, total_matched: number, total_matched_exact: boolean, skipped_note_count: number, skipped_notes: string[], truncated: boolean, matches: Array<{ path, title, matched_on: Record<string, unknown> }>, unevaluated_predicates: string[] }`.\n\n## `next`"
      )
    ).toEqual(["missing skipped-note inexactness contract"]);
    expect(api).toContain("skipped_pdf_candidates: string[]");
    expect(api).toContain("never parsed as Markdown");
    expect(api).toContain("preview it with `dry_run=true`");
    expect(api).toContain("Do not pass the object to `obsidian_append_to_note`");
    expect(api).not.toContain("pass to `validate_note_proposal` and then `append_to_note` (or rewrite the YAML block)");
    const freshnessContract =
      /\*\*v3\.10 — forgetting-aware freshness\.\*\*[\s\S]*?(?=\n\*\*Why prefer)/.exec(api)?.[0] ?? "";
    expect(freshnessContract).toContain("fixed `DEFAULT_STALE_DAYS` threshold of 365 days");
    expect(freshnessContract).toContain("independent of `--stale-days`");
    expect(freshnessContract).toContain("tunes only the optional recency-ranking half-life");
    const findStaleFlagThresholdDrift = (text: string): string | null =>
      /`stale` flag \(true when `age_days` ≥ `--stale-days`/i.exec(text)?.[0] ?? null;
    expect(findStaleFlagThresholdDrift(freshnessContract)).toBeNull();
    expect(findStaleFlagThresholdDrift("`stale` flag (true when `age_days` ≥ `--stale-days`, default 365)")).toBe(
      "`stale` flag (true when `age_days` ≥ `--stale-days`"
    );

    const findFeedbackStorageUnderclaim = (text: string): string | null =>
      /(?:stores?|holds?|sidecar)[^\n.]{0,80}(?:only\s+relative|relative\s+(?:note\s+)?paths?\s*\+\s*counts\s+only)/i.exec(
        text
      )?.[0] ?? null;
    const feedbackTruthSurfaces = [
      ["src/feedback.ts", await read("src/feedback.ts")],
      ["src/cli.ts", await read("src/cli.ts")],
      ["src/server.ts", await read("src/server.ts")],
      ["src/tool-registry.ts", await read("src/tool-registry.ts")],
      ["SECURITY.md", await read("SECURITY.md")],
      ["STABILITY.md", await read("STABILITY.md")],
      ["docs/api.md", api]
    ] as const;
    for (const [file, surface] of feedbackTruthSurfaces) {
      expect(surface, `${file} must disclose feedback vault identity`).toMatch(/(?:canonical )?absolute vault root/i);
      expect(findFeedbackStorageUnderclaim(surface), `${file} understates feedback data at rest`).toBeNull();
    }
    expect(
      findFeedbackStorageUnderclaim("The sidecar stores only relative note paths + counts and nothing else.")
    ).not.toBeNull();
    expect(findFeedbackStorageUnderclaim("The feedback sidecar holds relative paths + counts only.")).not.toBeNull();

    const rollbackSecurity = await read("SECURITY.md");
    expect(rollbackRecoveryDisclosureProblems(rollbackSecurity)).toEqual([]);
    expect(
      rollbackRecoveryDisclosureProblems(
        "All write paths obey --read-paths. Rename cancellation may store a recovery copy somewhere."
      )
    ).toEqual([
      "missing exact rollback recovery location",
      "missing raw snapshot disclosure",
      "missing original-path admission boundary",
      "missing derived-path privacy-filter exception",
      "missing public-read exclusion",
      "missing recovery namespace permissions",
      "missing manual retention and purge disclosure",
      "missing stopped-process purge boundary",
      "missing clear-command non-erasure disclosure"
    ]);
    for (const file of ["llms.txt", "llms-ctx.txt", "docs/COMPARISON.md"] as const) {
      expect(rollbackRecoveryAgentSurfaceProblems(file, await read(file))).toEqual([]);
    }
    expect(v4HistoryAttributionProblems(await read("llms.txt"), await read("llms-ctx.txt"))).toEqual([]);
    expect(
      v4HistoryAttributionProblems(
        "- **v4.0.0-rc.1:** official SDK; exact family suffixes and metadata format 4.",
        "published v4.0.0-rc.1 moved transports; current v4.0.0-rc.9 carries it"
      )
    ).toEqual([
      "llms.txt: rc.1 compatibility boundary missing",
      "llms.txt: later persistence break attributed to rc.1",
      "llms.txt: current v4.0.0 persistence boundary missing",
      "llms-ctx.txt: rc.1 compatibility boundary missing",
      "llms-ctx.txt: current v4.0.0 persistence boundary missing"
    ]);
    // v4.0.0 stable: an otherwise-valid surface that still carries the retired rc.9 label must fail,
    // so the current-boundary pin cannot silently regress to the prerelease wording.
    expect(
      v4HistoryAttributionProblems(
        "- **v4.0.0-rc.1:** on-disk persistence behavior remained compatible with v3 at that release.\n- **v4.0.0-rc.9 current persistence boundary:** exact family suffixes and metadata format 4.",
        "v4.0.0-rc.1 kept on-disk persistence formats compatible; the current `v4.0.0-rc.9` enforces exact family suffixes and metadata format 4."
      )
    ).toEqual([
      "llms.txt: current v4.0.0 persistence boundary missing",
      "llms-ctx.txt: current v4.0.0 persistence boundary missing"
    ]);
    expect(
      rollbackRecoveryAgentSurfaceProblems(
        "fixture.md",
        "Privacy filters apply at every write boundary. Local cache and indexes persist."
      )
    ).toEqual([
      "fixture.md: missing recovery namespace",
      "fixture.md: missing raw-byte disclosure",
      "fixture.md: missing original-filter boundary",
      "fixture.md: missing public-read exclusion",
      "fixture.md: missing manual purge",
      "fixture.md: missing clear-command non-erasure",
      "fixture.md: missing security-policy pointer"
    ]);
  });

  it("STABILITY.md tool-count header matches actual registered tool count", async () => {
    const stability = await read("STABILITY.md");
    const counts = await getActualCounts();
    // Match e.g. "### MCP tool names (44 tools)"
    const m = /MCP tool names \((\d+) tools?\)/.exec(stability);
    expect(m, "STABILITY.md must declare tool count in '### MCP tool names (N tools)' form").not.toBeNull();
    expect(Number.parseInt(m?.[1] ?? "0", 10)).toBe(counts.allTools);
  });

  it("STABILITY.md MCP prompts header matches actual prompt count", async () => {
    const stability = await read("STABILITY.md");
    const counts = await getActualCounts();
    // Match e.g. "### MCP prompts (19)"
    const m = /### MCP prompts \((\d+)\)/.exec(stability);
    expect(m, "STABILITY.md must declare prompts count in '### MCP prompts (N)' form").not.toBeNull();
    expect(Number.parseInt(m?.[1] ?? "0", 10)).toBe(counts.prompts);
  });

  // v3.9.0-rc.22 (full-audit batch 2) — α-class structural guard. The reranker
  // default alias drifted in STABILITY.md ("rerank-multilingual") vs the code
  // default ("rerank-bge") — the SAME drift fixed in rc.15 (TSDoc) + rc.16 (CLI
  // help). Pin STABILITY's "Default models" bullet to the code constant so this
  // 3rd-instance class can't recur on a packaged semver-contract doc.
  it("STABILITY.md reranker-default alias matches DEFAULT_RERANKER_ALIAS (rc.22 α-guard)", async () => {
    const stability = await read("STABILITY.md");
    const embeddings = await read("src/embeddings.ts");
    const cm = /DEFAULT_RERANKER_ALIAS\s*=\s*"([^"]+)"/.exec(embeddings);
    expect(cm, "src/embeddings.ts must define DEFAULT_RERANKER_ALIAS").not.toBeNull();
    const actual = cm?.[1] ?? "";
    const bullet = /\*\*Default models\.\*\*[^\n]*/.exec(stability)?.[0] ?? "";
    expect(bullet, "STABILITY.md must have a '**Default models.**' bullet").not.toBe("");
    expect(bullet, `Default-models bullet must name the actual reranker default '${actual}'`).toContain(actual);
    expect(
      bullet.includes("rerank-multilingual"),
      "Default-models bullet must NOT present rerank-multilingual as the default (α-class drift — see rc.15/16/22)"
    ).toBe(false);
  });

  // v3.10.0-rc.77 (full state-driven audit, LOW) — STABILITY.md (the packaged semver-contract
  // doc) attributed obsidian_full_text_search to `--persistent-index` ALONE, but server.ts:691
  // registers it under BOTH `--persistent-index` AND `--diagnostic-search-tools` (TOOL_MANIFEST
  // gating = "--persistent-index + --diagnostic-search-tools"). The existing STABILITY guards pin
  // the tool/prompt COUNTS but nothing pinned the per-flag GATING breakdown prose, so the drift
  // (live since v3.5.1) was never caught. Pure helper so a synthetic NEGATIVE control can prove
  // the detector isn't vacuous (rc.15 pattern).
  function stabilityGatingMismatches(
    stabilityText: string,
    manifest: ReadonlyArray<{ name: string; gating: string }>
  ): string[] {
    // Parse "**Read|Write — opt-in via|gated by <flags> (N):** `t1`, `t2`…" breakdown lines.
    const lineRe = /\*\*(?:Read|Write|Feedback) — (?:opt-in via|gated by) (.+?) \(\d+\):\*\*\s*(.+)/g;
    const named = new Map<string, string>(); // tool -> sorted flag-set as listed in STABILITY
    for (const m of stabilityText.matchAll(lineRe)) {
      const flags = [...(m[1] ?? "").matchAll(/`(--[\w-]+)`/g)].map((f) => f[1] as string).sort();
      const tools = [...(m[2] ?? "").matchAll(/`(obsidian_[a-z_]+)`/g)].map((t) => t[1] as string);
      for (const t of tools) named.set(t, flags.join(", "));
    }
    const out: string[] = [];
    for (const entry of manifest) {
      if (entry.gating === "always") continue;
      const expected = [...entry.gating.matchAll(/--[\w-]+/g)]
        .map((f) => f[0])
        .sort()
        .join(", ");
      const got = named.get(entry.name);
      if (got === undefined) {
        out.push(`${entry.name}: not listed under any opt-in/gated breakdown heading`);
      } else if (got !== expected) {
        out.push(`${entry.name}: STABILITY names [${got}] but TOOL_MANIFEST gating is [${expected}]`);
      }
    }
    return out;
  }

  it("STABILITY.md per-flag gating breakdown matches TOOL_MANIFEST gating (rc.77 full-audit α-guard)", async () => {
    const stability = await read("STABILITY.md");
    const mismatches = stabilityGatingMismatches(stability, TOOL_MANIFEST);
    expect(
      mismatches,
      `STABILITY.md opt-in/gated breakdown must match TOOL_MANIFEST gating:\n${mismatches.join("\n")}`
    ).toEqual([]);
  });

  it("stabilityGatingMismatches catches a wrong gating breakdown (NEGATIVE control)", () => {
    const fts = [{ name: "obsidian_full_text_search", gating: "--persistent-index + --diagnostic-search-tools" }];
    // The exact rc.77 drift — full_text_search listed under --persistent-index ALONE — must be caught.
    const wrong = "**Read — opt-in via `--persistent-index` (1):** `obsidian_full_text_search`.";
    const caught = stabilityGatingMismatches(wrong, fts);
    expect(caught).toHaveLength(1);
    expect(caught[0]).toContain("obsidian_full_text_search");
    // …and the corrected breakdown is accepted (POSITIVE control on the pure fn).
    const right =
      "**Read — opt-in via `--persistent-index` + `--diagnostic-search-tools` (1):** `obsidian_full_text_search`.";
    expect(stabilityGatingMismatches(right, fts)).toEqual([]);
  });

  // v3.9.0-rc.22 (full-audit batch 2) — OIA-check-count drift guard. ROADMAP.md
  // said "8 OIA checks" while the canonical count had reached 10 (Check 9 rc.14,
  // Check 10 rc.20). Pin every surface that states the count to oia-walk.mjs's
  // self-declared canonical number, so adding a check forces a docs sync.
  // Before Check 12c, hosted Node 22/24 and V8 measured this repo-copy plus
  // eight-child-OIA contract at 11.149s/7.682s/9.644s; local Node 25 took 15.332s.
  // The first full-census candidate 5f7c023 took 26.387s/26.970s on hosted Linux
  // and exposed the superlinear literal folder. Optimized SHA 4bf9043 still hit
  // 25s; provisional 45s SHA 43c60b7 completed in 38.279s/30.605s, exposing the
  // full cold-start/parse cost. Keep a finite 60s local budget (56.7% over the
  // hosted maximum); global 15s and every child OIA's 30s deadline stay intact.
  it("OIA check count is consistent across oia-walk.mjs, AGENTS.md, ROADMAP.md (rc.22)", async () => {
    await assertCoverageOiaEvidenceContract();
    const oia = await read("scripts/oia-walk.mjs");
    const canon = /canonical count is "(\d+)"/.exec(oia);
    expect(canon, 'scripts/oia-walk.mjs must declare `canonical count is "N"`').not.toBeNull();
    const n = Number.parseInt(canon?.[1] ?? "0", 10);
    expect(n, "canonical OIA count should be ≥ 10 as of rc.20").toBeGreaterThanOrEqual(10);
    const agents = await read("AGENTS.md");
    const agentsCounts = [...agents.matchAll(/drift scan[^\n]*?(\d+)\s+checks/g)].map((mm) =>
      Number.parseInt(mm[1] ?? "0", 10)
    );
    expect(agentsCounts.length, "AGENTS.md must state the OIA check count").toBeGreaterThan(0);
    for (const c of agentsCounts) expect(c, "AGENTS.md OIA count must match oia-walk canonical").toBe(n);
    const roadmap = await read("ROADMAP.md");
    const rm = /(\d+)\s+state-driven OIA drift checks/.exec(roadmap);
    expect(rm, "ROADMAP.md must state the OIA check count").not.toBeNull();
    expect(Number.parseInt(rm?.[1] ?? "0", 10), "ROADMAP.md OIA count must match oia-walk canonical").toBe(n);
  }, 60_000);

  it("package.json description tool-count matches actual count", async () => {
    const pkgRaw = await read("package.json");
    const pkg = JSON.parse(pkgRaw) as { description?: string };
    const counts = await getActualCounts();
    const desc = pkg.description ?? "";
    const m = /(\d+) tools/.exec(desc);
    expect(m, "package.json description must include 'N tools'").not.toBeNull();
    expect(Number.parseInt(m?.[1] ?? "0", 10)).toBe(counts.allTools);
  });

  it("package.json description prompt-count matches actual count", async () => {
    const pkgRaw = await read("package.json");
    const pkg = JSON.parse(pkgRaw) as { description?: string };
    const counts = await getActualCounts();
    const desc = pkg.description ?? "";
    const m = /(\d+) MCP prompts/.exec(desc);
    expect(m, "package.json description must include 'N MCP prompts'").not.toBeNull();
    expect(Number.parseInt(m?.[1] ?? "0", 10)).toBe(counts.prompts);
  });

  // v3.5.9 — number-word lookup for human-readable counts in CLI help / docs prose.
  // Restricted to 0-10 since tool counts won't realistically reach 11 without a
  // major surface redesign that would touch the help text anyway.
  const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

  it("CLI --enable-write help text mentions seven (not five) write tools", async () => {
    // The audit found the help text said "five write tools" while reality is 7.
    // Pin it to the actual count so adding/removing writes forces a help-text update.
    //
    // v3.5.12 — help strings live in src/cli-help.ts (shared between `serve`
    // and `serve-http`) per audit #4 LOW finding 3.1. Read from there.
    const cliHelpSrc = await read("src/cli-help.ts");
    const counts = await getActualCounts();
    const expectedWord = NUMBER_WORDS[counts.writes];
    expect(expectedWord, `write count ${counts.writes} outside 0-10 NUMBER_WORDS range`).toBeDefined();
    const helpMatch = /Enable the (\w+) write tools/.exec(cliHelpSrc);
    expect(
      helpMatch,
      "ENABLE_WRITE_HELP in src/cli-help.ts must follow 'Enable the <count-word> write tools' format"
    ).not.toBeNull();
    expect(helpMatch?.[1]).toBe(expectedWord);
  });

  // v3.5.12 audit #4 — section 3.1 caught that `serve` and `serve-http` had
  // different help strings for the SAME flag. Class fix: shared cli-help.ts
  // module. Invariant: every CLI flag accepted by BOTH subcommands must
  // reference the shared constant, not an inline string. Catches drift on
  // any newly-shared flag the next time someone forgets.
  it("flags accepted by both serve and serve-http must source help from src/cli-help.ts", async () => {
    // v3.6.0-rc.2: commander program.command() calls moved from src/index.ts
    // to src/cli.ts during the monolith split.
    const cliSrc = await read("src/cli.ts");
    const serveStart = cliSrc.indexOf('.command("serve",');
    const serveHttpStart = cliSrc.indexOf('.command("serve-http"');
    expect(serveStart, "serve subcommand definition not found").toBeGreaterThan(0);
    expect(serveHttpStart, "serve-http subcommand definition not found").toBeGreaterThan(0);
    const serveBlock = cliSrc.slice(serveStart, serveHttpStart);
    const afterServeHttp = cliSrc.indexOf(".command(", serveHttpStart + 1);
    const serveHttpBlock = cliSrc.slice(serveHttpStart, afterServeHttp > 0 ? afterServeHttp : cliSrc.length);

    const flagRe = /\.option\(\s*"(--[a-z-]+)"/g;
    const serveFlags = new Set([...serveBlock.matchAll(flagRe)].map((m) => m[1] ?? ""));
    const serveHttpFlags = new Set([...serveHttpBlock.matchAll(flagRe)].map((m) => m[1] ?? ""));
    const sharedFlags = [...serveFlags].filter((f) => serveHttpFlags.has(f));

    // Map of flag → expected shared-help constant. Extend as more flags
    // get extracted to src/cli-help.ts.
    const expectedConstFor: Record<string, string> = {
      "--enable-write": "ENABLE_WRITE_HELP",
      "--diagnostic-search-tools": "DIAGNOSTIC_SEARCH_TOOLS_HELP",
      "--persistent-index": "PERSISTENT_INDEX_HELP"
    };

    for (const flag of sharedFlags) {
      const expectedConst = expectedConstFor[flag];
      if (!expectedConst) continue; // Not yet extracted — future work.
      // `flag` comes from /--[a-z-]+/ matches, so it can only contain `-` and
      // lowercase letters — none are regex metachars outside character classes.
      // No escaping needed; embed directly. (CodeQL js/incomplete-sanitization
      // dismissed in v3.5.12 PR #62 — the prior .replace(/-/g, "\\-") was a
      // useless escape that CodeQL correctly flagged as an incomplete pattern.)
      const flagOptRe = new RegExp(`\\.option\\(\\s*"${flag}"\\s*,\\s*([^)]+?)\\s*\\)`, "g");
      const serveCall = [...serveBlock.matchAll(flagOptRe)][0]?.[1] ?? "";
      const httpCall = [...serveHttpBlock.matchAll(flagOptRe)][0]?.[1] ?? "";
      expect(
        serveCall,
        `serve's ${flag} help should reference ${expectedConst} from cli-help.ts (saw: ${serveCall})`
      ).toContain(expectedConst);
      expect(
        httpCall,
        `serve-http's ${flag} help should reference ${expectedConst} from cli-help.ts (saw: ${httpCall})`
      ).toContain(expectedConst);
    }

    // cli-help.ts must export each constant we're depending on.
    const cliHelpSrc = await read("src/cli-help.ts");
    for (const c of Object.values(expectedConstFor)) {
      expect(cliHelpSrc, `cli-help.ts must export ${c}`).toMatch(new RegExp(`export const ${c}\\s*=`));
    }
  });

  // v3.5.9 — class fix from external audit #3. The v3.5.1 invariants caught
  // tool/prompt count drift in README + STABILITY.md, but the same drift
  // recurred in 6 OTHER surfaces (docs/api.md, social-preview.svg, badge URL,
  // package.json description, source-code comments). Below: extend the
  // invariants to those surfaces so the next audit doesn't find the same
  // class of bug a 4th time.

  // Helper: count `it(` across tests/**.test.ts as a proxy for actual test
  // count. Not perfect (nested `it` in fixtures would inflate) but our tests
  // don't have nested it() blocks, verified manually. Cheaper than spawning
  // `vitest list` and works without a glob dep — walk tests/ via fs.readdir.
  async function countActualTests(): Promise<number> {
    const fs = await import("node:fs/promises");
    const files: string[] = [];
    async function walk(dir: string) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.name.endsWith(".test.ts")) files.push(full);
      }
    }
    await walk(path.join(repoRoot, "tests"));
    let count = 0;
    for (const f of files) {
      const body = await fs.readFile(f, "utf8");
      // Match `it("..."` or `it(\n  "...` — both common formatter shapes.
      const matches = [...body.matchAll(/^\s*(?:it|test)\s*[(]/gm)];
      count += matches.length;
    }
    return count;
  }

  function currentReleaseTestCountProblems(
    changelog: string,
    claude: string,
    version: string,
    actual: number
  ): string[] {
    const problems: string[] = [];
    const firstHeading = changelog.indexOf("\n## [");
    const nextHeading = changelog.indexOf("\n## [", firstHeading + 1);
    const latest = firstHeading < 0 ? "" : changelog.slice(firstHeading, nextHeading < 0 ? undefined : nextHeading);
    const unreleasedHeading = changelog.indexOf("\n## Unreleased");
    const unreleased =
      unreleasedHeading >= 0 && (firstHeading < 0 || unreleasedHeading < firstHeading)
        ? changelog.slice(unreleasedHeading, firstHeading < 0 ? undefined : firstHeading)
        : "";
    const currentChangelog = `${unreleased}\n${latest}`;
    const releaseArrowClaims = [...currentChangelog.matchAll(/→\s*(\d+)\s+source tests/g)].map((match) => match[1]);
    const releaseHeadingClaims = [...currentChangelog.matchAll(/### Tests \((\d+)\)/g)].map((match) => match[1]);
    const releaseClaims = [
      ...(releaseArrowClaims.length > 0 ? releaseArrowClaims : [undefined]),
      ...(releaseHeadingClaims.length > 0 ? releaseHeadingClaims : [undefined])
    ];
    const currentState = claude.split("\n").find((line) => line.startsWith("**Current state")) ?? "";
    const currentBullet = claude.split("\n").find((line) => line.startsWith(`- **v${version} `)) ?? "";
    const currentBulletClaims = [...currentBullet.matchAll(/→\s*(\d+)\s+source tests/g)].map((match) => match[1]);
    const claudeClaims = [
      /·\s*(\d+)\s+tests\s*·\s*11 languages/.exec(currentState)?.[1],
      ...(currentBulletClaims.length > 0 ? currentBulletClaims : [undefined])
    ];
    for (const [surface, claims] of [
      ["latest CHANGELOG", releaseClaims],
      ["CLAUDE current markers", claudeClaims]
    ] as const) {
      if (claims.some((claim) => claim === undefined)) problems.push(`${surface} is missing a current total`);
      for (const claim of claims) {
        if (claim !== undefined && Number.parseInt(claim, 10) !== actual) {
          problems.push(`${surface} claims ${claim}; actual is ${actual}`);
        }
      }
    }
    return problems;
  }

  it("README test-count claims match actual it() count across tests/*.test.ts", async () => {
    const readme = await read("README.md");
    const actual = await countActualTests();
    // Find every "N tests" / "N passing" / "N unit tests" mention in README.
    // All occurrences must agree with each other AND with the actual count.
    const allMentions = [
      ...readme.matchAll(/\b(\d+)\s+(?:passing|tests|unit tests)\b/g),
      ...readme.matchAll(/tests-(\d+)/g) // badge URL: tests-665%20passing
    ];
    expect(allMentions.length, "README must declare test count somewhere").toBeGreaterThan(0);
    for (const m of allMentions) {
      const claimed = Number.parseInt(m[1] ?? "0", 10);
      expect(claimed, `README mentions "${m[0]}" but actual test count is ${actual}`).toBe(actual);
    }
    const pkg = JSON.parse(await read("package.json")) as { version?: string };
    expect(
      currentReleaseTestCountProblems(await read("CHANGELOG.md"), await read("CLAUDE.md"), pkg.version ?? "", actual)
    ).toEqual([]);
    const staleTotals = currentReleaseTestCountProblems(
      "# Changelog\n\n## [0.0.0]\n**1 → 2 source tests.**\n### Tests (2)",
      "**Current state:** **46 tools · 19 prompts · 2 tests · 11 languages.**\n- **v0.0.0 candidate:** **1 → 2 source tests.**",
      "0.0.0",
      actual
    );
    expect(staleTotals).toContain(`latest CHANGELOG claims 2; actual is ${actual}`);
    expect(staleTotals).toContain(`CLAUDE current markers claims 2; actual is ${actual}`);
    const conflicting = actual + 1;
    const conflictingTotals = currentReleaseTestCountProblems(
      `# Changelog\n\n## [0.0.0]\n**1 → ${actual} source tests.**\n**2 → ${conflicting} source tests.**\n### Tests (${actual})`,
      `**Current state:** **46 tools · 19 prompts · ${actual} tests · 11 languages.**\n` +
        `- **v0.0.0 candidate:** **1 → ${actual} source tests.** **2 → ${conflicting} source tests.**`,
      "0.0.0",
      actual
    );
    expect(conflictingTotals).toContain(`latest CHANGELOG claims ${conflicting}; actual is ${actual}`);
    expect(conflictingTotals).toContain(`CLAUDE current markers claims ${conflicting}; actual is ${actual}`);
    const unreleasedTotals = currentReleaseTestCountProblems(
      `# Changelog\n\n## Unreleased\n**${actual} → ${conflicting} source tests.**\n\n` +
        `## [0.0.0]\n**1 → ${actual} source tests.**`,
      `**Current state:** **46 tools · 19 prompts · ${actual} tests · 11 languages.**\n` +
        `- **v0.0.0 candidate:** **1 → ${actual} source tests.**`,
      "0.0.0",
      actual
    );
    expect(unreleasedTotals).toContain(`latest CHANGELOG claims ${conflicting}; actual is ${actual}`);
  });

  it("package.json description test count matches actual", async () => {
    const pkgRaw = await read("package.json");
    const pkg = JSON.parse(pkgRaw) as { description?: string };
    const actual = await countActualTests();
    const m = /(\d+)\s+tests/.exec(pkg.description ?? "");
    if (m) {
      // Test count in package.json description is optional, but if present,
      // it must match.
      expect(Number.parseInt(m[1] ?? "0", 10)).toBe(actual);
    }
  });

  it("social-preview composition keeps the TOP-1 message and exact proof count", async () => {
    const svg = await read("assets/social-preview.svg");
    const renderer = await read("scripts/render-social-preview.mjs");
    const pkgRaw = await read("package.json");
    const lockRaw = await read("package-lock.json");
    const fontProvenanceRaw = await read("assets/fonts/font-provenance.json");
    const actual = await countActualTests();
    const actualTools = manifestToolNames().size;
    const actualPrompts = registeredNames(await read("src/prompts.ts"), "registerPrompt").size;
    const previewProblems = (candidate: string): string[] => {
      const problems: string[] = [];
      for (const marker of [
        "#1 OBSIDIAN MCP",
        "YOUR VAULT.",
        "YOUR AGENTS.",
        "Fresh, cited AI memory. Read-only by default.",
        "Hybrid Markdown/PDF recall · Dataview/Bases tools.",
        "FRESHNESS-AWARE",
        "READ-ONLY DEFAULT"
      ]) {
        if (!candidate.includes(marker)) problems.push(`missing ${marker}`);
      }
      if (candidate.includes("WORKFLOWS")) problems.push("stale WORKFLOWS label");
      for (const [label, expected] of [
        ["MCP TOOLS", actualTools],
        ["MCP PROMPTS", actualPrompts],
        ["TESTS", actual]
      ] as const) {
        const near = new RegExp(`${label}<\\/text>\\s*<text[^>]*>(\\d+)<\\/text>`, "i").exec(candidate);
        if (!near) problems.push(`missing ${label} proof`);
        else if (Number.parseInt(near[1] ?? "0", 10) !== expected) {
          problems.push(`stale ${label} count ${near[1]}`);
        }
      }
      return problems;
    };
    const deterministicRendererProblems = (
      candidateRenderer: string,
      candidateSvg: string,
      candidatePkgRaw: string,
      candidateLockRaw: string
    ): string[] => {
      const problems: string[] = [];
      const imports = [...candidateRenderer.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1] ?? "");
      const pkg = JSON.parse(candidatePkgRaw) as {
        devDependencies?: Record<string, string>;
        files?: string[];
      };
      const lock = JSON.parse(candidateLockRaw) as {
        packages?: Record<string, { dev?: boolean; integrity?: string; version?: string }>;
      };
      if (!imports.includes("@resvg/resvg-wasm")) problems.push("renderer must import the pinned WASM rasterizer");
      for (const nativeRenderer of ["sharp", "@napi-rs/canvas", "canvas"]) {
        if (imports.includes(nativeRenderer)) problems.push(`renderer must not import native ${nativeRenderer}`);
      }
      for (const marker of [
        'import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm")',
        '"LiberationSans-Regular.ttf"',
        '"LiberationSans-Bold.ttf"',
        '"LICENSE_LIBERATION"',
        '"font-provenance.json"',
        "assertFontProvenance(JSON.parse(provenanceRaw), fontBuffers, license);",
        "fontBuffers",
        'href="data:image/png;base64,'
      ]) {
        if (!candidateRenderer.includes(marker)) problems.push(`renderer missing deterministic input ${marker}`);
      }
      if (/\b(?:fontFiles|fontDirs|loadSystemFonts)\b/.test(candidateRenderer)) {
        problems.push("renderer must not consult system font configuration");
      }
      if (!candidateSvg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640"')) {
        problems.push("SVG must declare the canonical 1280x640 viewport");
      }
      if (!candidateSvg.includes('font-family="Liberation Sans"')) {
        problems.push("SVG must use only the committed Liberation Sans family");
      }
      if (/(?:-apple-system|BlinkMacSystemFont|Segoe UI|Roboto|Helvetica|Arial|sans-serif)/.test(candidateSvg)) {
        problems.push("SVG must not name a platform font fallback");
      }
      if (pkg.devDependencies?.["@resvg/resvg-wasm"] !== "2.6.2") {
        problems.push("WASM renderer must be an exact devDependency");
      }
      const lockEntry = lock.packages?.["node_modules/@resvg/resvg-wasm"];
      if (lockEntry?.version !== "2.6.2" || lockEntry.dev !== true || !lockEntry.integrity?.startsWith("sha512-")) {
        problems.push("WASM renderer lock entry must pin version, integrity, and dev scope");
      }
      const publishedAssets = pkg.files?.filter((entry) => entry === "assets" || entry.startsWith("assets/")) ?? [];
      if (publishedAssets.length !== 1 || publishedAssets[0] !== "assets/social-preview.png") {
        problems.push("only the rendered social preview may enter the published npm package");
      }
      return problems;
    };
    expect(previewProblems(svg)).toEqual([]);
    expect(previewProblems(replaceExactly(svg, "YOUR AGENTS.", "ONE AGENT.", 1))).toContain("missing YOUR AGENTS.");
    expect(previewProblems(replaceExactly(svg, `>${actual}</text>`, `>${actual + 1}</text>`, 1))).toContain(
      `stale TESTS count ${actual + 1}`
    );
    expect(previewProblems(replaceExactly(svg, `>${actualTools}</text>`, `>${actualTools + 1}</text>`, 1))).toContain(
      `stale MCP TOOLS count ${actualTools + 1}`
    );
    expect(
      previewProblems(replaceExactly(svg, `>${actualPrompts}</text>`, `>${actualPrompts + 1}</text>`, 1))
    ).toContain(`stale MCP PROMPTS count ${actualPrompts + 1}`);
    expect(previewProblems(replaceExactly(svg, "MCP PROMPTS", "WORKFLOWS", 1))).toContain("stale WORKFLOWS label");

    expect(deterministicRendererProblems(renderer, svg, pkgRaw, lockRaw)).toEqual([]);
    expect(
      deterministicRendererProblems(
        replaceExactly(renderer, 'from "@resvg/resvg-wasm"', 'from "sharp"', 1),
        svg,
        pkgRaw,
        lockRaw
      )
    ).toEqual(
      expect.arrayContaining([
        "renderer must import the pinned WASM rasterizer",
        "renderer must not import native sharp"
      ])
    );
    expect(
      deterministicRendererProblems(
        renderer,
        replaceExactly(svg, 'font-family="Liberation Sans"', 'font-family="-apple-system, Arial"', 1),
        pkgRaw,
        lockRaw
      )
    ).toEqual(
      expect.arrayContaining([
        "SVG must use only the committed Liberation Sans family",
        "SVG must not name a platform font fallback"
      ])
    );
    expect(
      deterministicRendererProblems(
        renderer,
        svg,
        replaceExactly(pkgRaw, '"@resvg/resvg-wasm": "2.6.2"', '"@resvg/resvg-wasm": "^2.6.2"', 1),
        lockRaw
      )
    ).toContain("WASM renderer must be an exact devDependency");
    expect(
      deterministicRendererProblems(
        renderer,
        svg,
        replaceExactly(pkgRaw, '"assets/social-preview.png"', '"assets"', 1),
        lockRaw
      )
    ).toContain("only the rendered social preview may enter the published npm package");
    expect(
      deterministicRendererProblems(
        replaceExactly(
          renderer,
          "assertFontProvenance(JSON.parse(provenanceRaw), fontBuffers, license);",
          "void provenanceRaw;",
          1
        ),
        svg,
        pkgRaw,
        lockRaw
      )
    ).toContain(
      "renderer missing deterministic input assertFontProvenance(JSON.parse(provenanceRaw), fontBuffers, license);"
    );

    expect(renderer).toContain('"social-preview-art.png"');
    expect((await fs.stat(path.join(repoRoot, "assets/social-preview-art.png"))).size).toBeGreaterThan(100_000);
    const fontFiles = ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf"] as const;
    const provenance = JSON.parse(fontProvenanceRaw) as PreviewFontProvenance;
    const bundled = new Map<string, Buffer>();
    for (const file of [...fontFiles, "LICENSE_LIBERATION"]) {
      bundled.set(file, await fs.readFile(path.join(repoRoot, "assets", "fonts", file)));
    }
    const fontEvidence = { manifestRaw: fontProvenanceRaw, bundled };
    expect(previewFontProvenanceProblems(fontEvidence)).toEqual([]);

    const regular = bundled.get("LiberationSans-Regular.ttf");
    expect(regular).toBeDefined();
    const damagedRegular = Buffer.from(regular ?? []);
    damagedRegular[damagedRegular.length - 1] = (damagedRegular[damagedRegular.length - 1] ?? 0) ^ 1;
    expect(
      previewFontProvenanceProblems({
        ...fontEvidence,
        bundled: new Map(bundled).set("LiberationSans-Regular.ttf", damagedRegular)
      })
    ).toContain("bundled digest drift LiberationSans-Regular.ttf");

    const staleDigestManifest: PreviewFontProvenance = {
      ...provenance,
      fonts: provenance.fonts.map((font, index) => (index === 0 ? { ...font, sha256: "0".repeat(64) } : font))
    };
    expect(
      previewFontProvenanceProblems({ ...fontEvidence, manifestRaw: JSON.stringify(staleDigestManifest) })
    ).toEqual(
      expect.arrayContaining([
        "reviewed release digest drift LiberationSans-Regular.ttf",
        "bundled digest drift LiberationSans-Regular.ttf"
      ])
    );

    const staleMetadataManifest: PreviewFontProvenance = {
      ...provenance,
      fonts: provenance.fonts.map((font, index) => (index === 0 ? { ...font, subfamily: "Book" } : font))
    };
    expect(
      previewFontProvenanceProblems({ ...fontEvidence, manifestRaw: JSON.stringify(staleMetadataManifest) })
    ).toContain("font metadata drift LiberationSans-Regular.ttf:subfamily");

    const staleSourceManifest: PreviewFontProvenance = {
      ...provenance,
      source: { ...provenance.source, tag: "2.1.4" }
    };
    expect(
      previewFontProvenanceProblems({ ...fontEvidence, manifestRaw: JSON.stringify(staleSourceManifest) })
    ).toContain("font rights-holder release is not locked");

    const staleRightsManifest: PreviewFontProvenance = {
      ...provenance,
      fonts: provenance.fonts.map((font, index) =>
        index === 0 ? { ...font, embeddedLicenseDescription: "Licensed under an unreviewed license" } : font
      )
    };
    expect(
      previewFontProvenanceProblems({ ...fontEvidence, manifestRaw: JSON.stringify(staleRightsManifest) })
    ).toEqual(
      expect.arrayContaining([
        "embedded font rights drift LiberationSans-Regular.ttf",
        "font metadata drift LiberationSans-Regular.ttf:embeddedLicenseDescription"
      ])
    );

    const license = bundled.get("LICENSE_LIBERATION");
    expect(license).toBeDefined();
    const damagedLicense = Buffer.concat([license ?? Buffer.alloc(0), Buffer.from("\nmutation")]);
    expect(
      previewFontProvenanceProblems({
        ...fontEvidence,
        bundled: new Map(bundled).set("LICENSE_LIBERATION", damagedLicense)
      })
    ).toContain("font license digest drift");

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-social-preview-"));
    try {
      const outputs = [path.join(tempRoot, "first.png"), path.join(tempRoot, "second.png")];
      for (const output of outputs) {
        const rendered = spawnSync(
          process.execPath,
          [path.join(repoRoot, "scripts/render-social-preview.mjs"), "--output", output],
          { cwd: repoRoot, encoding: "utf8", timeout: 30_000 }
        );
        expect(rendered.status, `${rendered.stdout}\n${rendered.stderr}`).toBe(0);
      }
      const [first, second, committed] = await Promise.all([
        fs.readFile(outputs[0] ?? ""),
        fs.readFile(outputs[1] ?? ""),
        fs.readFile(path.join(repoRoot, "assets/social-preview.png"))
      ]);
      expect(sha256(first)).toBe(sha256(second));
      expect(sha256(first)).toBe(sha256(committed));
      expect(first.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(first.readUInt32BE(16)).toBe(1280);
      expect(first.readUInt32BE(20)).toBe(640);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  // v3.9.0-rc.37 (audit F1) — ROADMAP.md carried a stale "Process maturity —
  // N tests" claim (1020, drifted from the canonical 1026/1038) that NO gate
  // caught: it was absent from the scope-completeness AUDIT_FILES and from the
  // docs-consistency surfaces. Both gaps are now closed (AUDIT_FILES + this
  // invariant). The 3-4-digit pattern pins the maturity TOTAL while ignoring
  // the "+15 tests" / "+7 tests" per-RC deltas in the changelog-style bullets.
  it("ROADMAP.md test-count claim matches actual it() count", async () => {
    const roadmap = await read("ROADMAP.md");
    const actual = await countActualTests();
    const totals = [...roadmap.matchAll(/\b(\d{3,4})\s+tests\b/g)];
    expect(totals.length, "ROADMAP must state the maturity test total").toBeGreaterThan(0);
    for (const m of totals) {
      expect(Number.parseInt(m[1] ?? "0", 10), `ROADMAP "${m[0]}" must equal actual ${actual}`).toBe(actual);
    }
  });

  // v3.10.0-rc.21 (audit M2) — ROADMAP.md was the ONE tool-count surface NOT
  // covered by the README/STABILITY/COMPARISON/api.md/llms.txt total-tool-count
  // pins above, so its "44 tool descriptions" (the TDQS item) silently drifted
  // while every guarded surface stayed at 45. Pin it too. Pure check + NEGATIVE
  // control (CLAUDE.md rule since v3.6.4).
  function checkRoadmapToolCount(roadmap: string, total: number): string | null {
    const m = /(\d+) tool descriptions/.exec(roadmap);
    if (!m) return "ROADMAP.md must state 'N tool descriptions' (the TDQS item) so the tool count stays pinned";
    const claimed = Number.parseInt(m[1] ?? "0", 10);
    return claimed === total ? null : `ROADMAP.md "${m[0]}" but TOOL_MANIFEST has ${total} tools`;
  }
  it("ROADMAP.md tool-count claim matches TOOL_MANIFEST (rc.21 M2)", async () => {
    const roadmap = await read("ROADMAP.md");
    expect(checkRoadmapToolCount(roadmap, TOOL_MANIFEST.length)).toBeNull();
  });
  it("NEGATIVE: checkRoadmapToolCount flags drift / missing claim (rc.21 M2)", () => {
    expect(checkRoadmapToolCount("TDQS pass on all 44 tool descriptions", 45)).not.toBeNull(); // drift
    expect(checkRoadmapToolCount("TDQS pass on all 45 tool descriptions", 45)).toBeNull(); // match
    expect(checkRoadmapToolCount("no tool-count mention here", 45)).not.toBeNull(); // require-present
  });

  // v3.7.4 — close the "Hardcoded counts in docs without an invariant"
  // anti-pattern gap (Rule since v3.5.9 per CLAUDE.md). Previously docs-
  // consistency gated tool count, prompt count, and test count, but the
  // `package.json#description` claim "5 cross-encoder reranker models" was
  // not enforced. If RERANKER_MODELS grows/shrinks, the npm description
  // would drift silently.
  // v3.7.11 (round-13 audit) — extend hardcoded-counts gate to
  // docs/COMPARISON.md, which had stale "670 tests" / "44 tools" /
  // "19 prompts" claims that the v3.7.4 gate scope didn't include.
  // Round-12 caught "670" → "786" drift; this invariant locks the
  // counts in COMPARISON.md against actual values going forward.
  it("docs/COMPARISON.md hardcoded tool/prompt counts match actual", async () => {
    const comparisonMd = await read("docs/COMPARISON.md");
    const counts = await getActualCounts();
    // Match standalone "N tools" / "M prompts" mentions in COMPARISON
    // (e.g. "44 tools + 19 prompts" appears in line 117). Skip if no
    // matches found — the file is allowed to not mention counts at all.
    const toolMatches = [...comparisonMd.matchAll(/(\d+)\s+tools\b/g)];
    for (const m of toolMatches) {
      const claimed = Number.parseInt(m[1] ?? "0", 10);
      expect(claimed, `COMPARISON.md mentions "${m[0]}" but actual tool count is ${counts.allTools}`).toBe(
        counts.allTools
      );
    }
    const promptMatches = [...comparisonMd.matchAll(/(\d+)\s+prompts\b/g)];
    for (const m of promptMatches) {
      const claimed = Number.parseInt(m[1] ?? "0", 10);
      expect(claimed, `COMPARISON.md mentions "${m[0]}" but actual prompt count is ${counts.prompts}`).toBe(
        counts.prompts
      );
    }
    // v3.10.0-rc.28 — also pin the "| Tool count | N |" comparison-table cell.
    // The "N tools" regex above can't see a bare table cell, so it stayed stale
    // at 44 (one behind the 45th tool, obsidian_stale_notes) until rc.28.
    // v3.10.0-rc.32 (audit LOW) — presence-assert (not vacuous-on-deletion).
    const cellMatch = /Tool count\s*\|\s*\**(\d+)\**/.exec(comparisonMd);
    expect(cellMatch, 'COMPARISON.md must keep the "| Tool count | N |" row').not.toBeNull();
    expect(
      Number.parseInt(cellMatch?.[1] ?? "0", 10),
      `COMPARISON.md "Tool count | N" must equal the registered tool count (${counts.allTools})`
    ).toBe(counts.allTools);
  });

  // v3.7.13 M12 — extend COMPARISON.md gate to test count. The audit round-15
  // caught "Test count (public) | **786** |" while README+package said 787;
  // the previous COMPARISON gate covered tools+prompts but missed test count.
  // Now any "**N**" cell in the same table row as the literal "Test count"
  // must equal the actual test declaration count.
  it("docs/COMPARISON.md test count matches actual", async () => {
    const comparisonMd = await read("docs/COMPARISON.md");
    const actualTests = await countActualTests();
    const m = /\|\s*Test count[^|]*\|\s*\*\*(\d+)\*\*/.exec(comparisonMd);
    if (!m) return; // Claim is optional; if absent, nothing to check.
    const claimed = Number.parseInt(m[1] ?? "0", 10);
    expect(
      claimed,
      `COMPARISON.md "Test count (public) | **${claimed}**" but actual test count is ${actualTests}`
    ).toBe(actualTests);
  });

  // v3.7.12 H4 — every TypeScript symbol STABILITY.md promises as stable
  // must have a matching `./<name>` entry in package.json#exports, otherwise
  // ESM consumers can only reach it via deep imports (which TypeScript
  // resolution flat-out refuses past Node16/NodeNext). Round-14 external
  // audit caught `TOOL_MANIFEST` advertised as stable but missing from
  // exports — fixed in v3.7.12 H4. This invariant locks the parity so a
  // future module added to STABILITY.md without a matching exports entry
  // fails CI rather than silently shipping unreachable.
  it("every STABILITY.md-promised module has a package.json#exports entry (H4)", async () => {
    const stability = await read("STABILITY.md");
    const pkgRaw = await read("package.json");
    const pkg = JSON.parse(pkgRaw) as { exports?: Record<string, unknown> };
    const exports = pkg.exports ?? {};

    // Pull every "src/<name>.ts" reference out of STABILITY.md and map to
    // the canonical "./<name>" export key. The pattern is the parenthetical
    // backticked source path next to each promised symbol bullet.
    const srcRe = /\(`src\/([a-z][a-z0-9-]*)\.ts`\)/gi;
    const promised = new Set<string>();
    for (const m of stability.matchAll(srcRe)) {
      const mod = m[1];
      if (!mod) continue;
      // `index` is the root entry `.` — covered by `"./index"` would be a
      // duplicate of `"."` in exports, so skip it here.
      if (mod === "index") continue;
      promised.add(mod);
    }
    expect(promised.size, "STABILITY.md must promise at least one optional module").toBeGreaterThan(0);

    for (const mod of promised) {
      const key = `./${mod}`;
      expect(
        exports[key],
        `STABILITY.md promises src/${mod}.ts as stable but package.json#exports is missing "${key}"`
      ).toBeDefined();
    }

    // AH-1 public-doc class guard — every code subpath exported by the npm
    // package must be a TypeDoc entry point. `src/tools/index.ts` is the sole
    // docs-only barrel because individual MCP tool helpers are intentionally
    // documented without becoming package subpaths.
    const expectedTypeDocEntries = new Set<string>(["src/tools/index.ts"]);
    for (const value of Object.values(exports)) {
      if (typeof value !== "object" || value === null) continue;
      const types = (value as { types?: unknown }).types;
      if (typeof types !== "string" || !types.startsWith("./dist/") || !types.endsWith(".d.ts")) continue;
      expectedTypeDocEntries.add(`src/${types.slice("./dist/".length, -".d.ts".length)}.ts`);
    }
    const typeDocEntries = (source: string): Set<string> => {
      const parsed = ts.parseConfigFileTextToJson("typedoc.json", source);
      if (parsed.error) return new Set();
      const config = parsed.config as { entryPoints?: unknown };
      return new Set(
        Array.isArray(config.entryPoints)
          ? config.entryPoints.filter((entry): entry is string => typeof entry === "string")
          : []
      );
    };
    const typeDocEntryPointProblems = (source: string): string[] => {
      const actual = typeDocEntries(source);
      const problems: string[] = [];
      for (const expected of expectedTypeDocEntries) {
        if (!actual.has(expected)) problems.push(`TypeDoc is missing public entry point ${expected}`);
      }
      for (const entry of actual) {
        if (!expectedTypeDocEntries.has(entry)) problems.push(`TypeDoc exposes non-public entry point ${entry}`);
      }
      return problems;
    };
    const typeDocConfig = await read("typedoc.json");
    expect(typeDocEntryPointProblems(typeDocConfig)).toEqual([]);
    const typeDocVariant = (entryPoints: readonly string[], extra: Readonly<Record<string, unknown>> = {}): string =>
      JSON.stringify({ ...extra, entryPoints });
    const withoutEmbedDb = [...typeDocEntries(typeDocConfig)].filter((entry) => entry !== "src/embed-db.ts");
    const missingPublicEntry = typeDocVariant(withoutEmbedDb);
    expect(typeDocEntryPointProblems(missingPublicEntry)).toContain(
      "TypeDoc is missing public entry point src/embed-db.ts"
    );
    expect(typeDocEntryPointProblems(`// "src/embed-db.ts"\n${missingPublicEntry}`)).toContain(
      "TypeDoc is missing public entry point src/embed-db.ts"
    );
    const decoyPublicEntry = typeDocVariant(withoutEmbedDb, { decoy: ["src/embed-db.ts"] });
    expect(typeDocEntryPointProblems(decoyPublicEntry)).toContain(
      "TypeDoc is missing public entry point src/embed-db.ts"
    );
    const internalEntry = typeDocVariant([...typeDocEntries(typeDocConfig), "src/internal.ts"]);
    expect(typeDocEntryPointProblems(internalEntry)).toContain(
      "TypeDoc exposes non-public entry point src/internal.ts"
    );

    // AH-1/AH-2 — compile receipt compatibility plus ownership discovery through the
    // package's real NodeNext self-reference, not a source-file deep import.
    // CI always builds before tests. A direct local `npm test` may legitimately
    // run without dist/, so only CI treats a missing declaration as a failure;
    // the local path returns without claiming compile-consumer evidence.
    const publicDeclarations = [
      ["@oomkapwn/enquire-mcp", path.join(repoRoot, "dist", "index.d.ts")],
      ["@oomkapwn/enquire-mcp/fts5", path.join(repoRoot, "dist", "fts5.d.ts")],
      ["@oomkapwn/enquire-mcp/embed-db", path.join(repoRoot, "dist", "embed-db.d.ts")],
      ["@oomkapwn/enquire-mcp/hnsw", path.join(repoRoot, "dist", "hnsw.d.ts")]
    ] as const;
    const missingDeclarations: string[] = [];
    for (const [, declarationPath] of publicDeclarations) {
      try {
        await fs.access(declarationPath);
      } catch {
        missingDeclarations.push(path.relative(repoRoot, declarationPath));
      }
    }
    if (missingDeclarations.length > 0) {
      if (process.env.CI) {
        throw new Error(`public consumer declarations missing after CI build: ${missingDeclarations.join(", ")}`);
      }
      return;
    }

    const virtualConsumerPath = path.join(repoRoot, "tests", "fixtures", "persisted-index-public-consumer.mts");
    const canonicalPath = (filePath: string): string => {
      const resolved = path.resolve(filePath);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const canonicalVirtualPath = canonicalPath(virtualConsumerPath);
    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: ["node"]
    };

    const publicConsumerSource = (): string => `
import type {
  EmbedChunkKind,
  EmbedDb,
  EmbedDbConfigDiscovery,
  EmbedDbOwnedMeta,
  EmbedQuantization,
  EmbedReceiptSearchHit,
  EmbedSearchHit
} from "@oomkapwn/enquire-mcp/embed-db";
import type { ServerDeps } from "@oomkapwn/enquire-mcp";
import type {
  ChunkKind,
  FtsIndex,
  FtsIndexDiscovery,
  FtsIndexOwnedMeta,
  FtsReceiptChunk,
  FtsReceiptSearchHit,
  FtsSearchHit,
  TokenizeMode
} from "@oomkapwn/enquire-mcp/fts5";
import type { HnswPersistedMeta } from "@oomkapwn/enquire-mcp/hnsw";

type EmbedDbModule = typeof import("@oomkapwn/enquire-mcp/embed-db");
type FtsModule = typeof import("@oomkapwn/enquire-mcp/fts5");
type HnswModule = typeof import("@oomkapwn/enquire-mcp/hnsw");
type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? (<Value>() => Value extends Right ? 1 : 2) extends
        (<Value>() => Value extends Left ? 1 : 2)
      ? true
      : false
    : false;
type Assert<Condition extends true> = Condition;
type FtsSearchOptions = {
  limit?: number;
  folder?: string;
  tag?: string;
  sinceMtimeMs?: number;
};
type EmbedSearchOptions = { folder?: string; minScore?: number };
type EmbedPeekMeta = {
  schema_version?: string;
  vault_root?: string;
  model_alias?: string;
  dim?: string;
  quantization?: string;
} | null;
type FtsPeekMeta = {
  schema_version?: string;
  vault_root?: string;
  tokenize_mode?: TokenizeMode;
} | null;
type ExpectedEmbedDbConfigDiscovery =
  | { readonly kind: "missing" }
  | { readonly kind: "empty" }
  | { readonly kind: "refused" }
  | { readonly kind: "owned"; readonly meta: Readonly<EmbedDbOwnedMeta> };
type ExpectedFtsIndexDiscovery =
  | { readonly kind: "missing" }
  | { readonly kind: "empty" }
  | { readonly kind: "owned"; readonly meta: Readonly<FtsIndexOwnedMeta> }
  | { readonly kind: "refused" };
type LegacyEmbedVectorRow = {
  label: number;
  vector: Float32Array;
  rel_path: string;
  chunk_index: number;
  line_start: number;
  line_end: number;
  text_preview: string;
  kind: EmbedChunkKind;
};
type LegacyHnswRow = {
  rel_path: string;
  chunk_index: number;
  line_start: number;
  line_end: number;
  text_preview: string;
  kind: EmbedChunkKind;
};
type ExpectedHnswPersistedMetaV1 = {
  formatVersion: 1;
  dim: number;
  size: number;
  signature: string;
  rowsByLabel: Record<string, LegacyHnswRow>;
  writtenAt: string;
};

export type PersistedIndexPublicConsumerContract = [
  Assert<Equal<ServerDeps["enabledTools"], Set<string>>>,
  Assert<Equal<ChunkKind, "md" | "pdf">>,
  Assert<Equal<TokenizeMode, "unicode61" | "trigram">>,
  Assert<
    Equal<
      FtsIndexOwnedMeta,
      {
        readonly schema_version: string;
        readonly vault_root: string;
        readonly tokenize_mode: TokenizeMode;
      }
    >
  >,
  Assert<Equal<FtsIndexDiscovery, ExpectedFtsIndexDiscovery>>,
  Assert<Equal<FtsIndex["open"], (expectedDiscovery?: FtsIndexDiscovery) => Promise<void>>>,
  Assert<
    Equal<
      FtsModule["assertTokenizeMode"],
      (value: unknown, label?: string) => TokenizeMode
    >
  >,
  Assert<
    Equal<
      FtsModule["discoverFtsIndexConfig"],
      (file: string, expectedVaultRoot: string) => Promise<FtsIndexDiscovery>
    >
  >,
  Assert<
    Equal<
      FtsModule["peekFtsMetaSafe"],
      (file: string, expectedVaultRoot?: string) => Promise<FtsPeekMeta>
    >
  >,
  Assert<
    Equal<
      keyof FtsSearchHit,
      "rel_path" | "chunk_index" | "line_start" | "line_end" | "snippet" | "score" | "kind"
    >
  >,
  Assert<
    Equal<
      FtsIndex["search"],
      (rawQuery: string, opts?: FtsSearchOptions) => FtsSearchHit[]
    >
  >,
  Assert<
    Equal<
      FtsIndex["getChunk"],
      (
        relPath: string,
        chunkIndex: number
      ) => { content: string; line_start: number; line_end: number } | null
    >
  >,
  Assert<
    Equal<
      FtsIndex["searchWithReceipts"],
      (rawQuery: string, opts?: FtsSearchOptions) => FtsReceiptSearchHit[]
    >
  >,
  Assert<
    Equal<
      FtsIndex["getChunkWithReceipt"],
      (relPath: string, chunkIndex: number) => FtsReceiptChunk | null
    >
  >,
  Assert<Equal<FtsReceiptSearchHit["indexed_mtime_ms"], number>>,
  Assert<Equal<FtsReceiptSearchHit["indexed_revision"], number>>,
  Assert<
    Equal<
      keyof FtsReceiptSearchHit,
      keyof FtsSearchHit | "indexed_mtime_ms" | "indexed_revision"
    >
  >,
  Assert<
    Equal<
      keyof FtsReceiptChunk,
      | "rel_path"
      | "kind"
      | "indexed_mtime_ms"
      | "indexed_revision"
      | "content"
      | "line_start"
      | "line_end"
    >
  >,
  Assert<Equal<EmbedChunkKind, "md" | "pdf">>,
  Assert<Equal<EmbedQuantization, "f32" | "int8">>,
  Assert<
    Equal<
      EmbedDbOwnedMeta,
      {
        readonly schema_version: string;
        readonly vault_root: string;
        readonly model_alias: string;
        readonly dim: string;
        readonly quantization?: EmbedQuantization;
        readonly instance_uuid?: string;
        readonly mutation_epoch?: string;
      }
    >
  >,
  Assert<Equal<EmbedDbConfigDiscovery, ExpectedEmbedDbConfigDiscovery>>,
  Assert<Equal<EmbedDb["open"], (expectedDiscovery?: EmbedDbConfigDiscovery) => Promise<void>>>,
  Assert<
    Equal<
      EmbedDbModule["discoverEmbedDbConfig"],
      (file: string, expectedVaultRoot: string) => Promise<EmbedDbConfigDiscovery>
    >
  >,
  Assert<
    Equal<
      EmbedDbModule["discoverEmbedDbConfigCached"],
      (file: string, expectedVaultRoot: string) => Promise<EmbedDbConfigDiscovery>
    >
  >,
  Assert<
    Equal<
      EmbedDbModule["assertEmbedDbRecoveryOwnership"],
      (file: string, expectedVaultRoot: string) => Promise<void>
    >
  >,
  Assert<
    Equal<
      EmbedDbModule["peekEmbedDbMeta"],
      (file: string, expectedVaultRoot?: string) => Promise<EmbedPeekMeta>
    >
  >,
  Assert<
    Equal<
      EmbedDbModule["peekEmbedDbMetaCached"],
      (file: string, expectedVaultRoot?: string) => Promise<EmbedPeekMeta>
    >
  >,
  Assert<
    Equal<
      keyof EmbedSearchHit,
      | "rel_path"
      | "chunk_index"
      | "line_start"
      | "line_end"
      | "text_preview"
      | "score"
      | "kind"
    >
  >,
  Assert<
    Equal<
      EmbedDb["search"],
      (
        queryVec: Float32Array,
        k: number,
        opts?: EmbedSearchOptions
      ) => EmbedSearchHit[]
    >
  >,
  Assert<
    Equal<
      EmbedDb["searchWithReceipts"],
      (
        queryVec: Float32Array,
        k: number,
        opts?: EmbedSearchOptions
      ) => EmbedReceiptSearchHit[]
    >
  >,
  Assert<
    Equal<
      EmbedDb["upsertNote"],
      (
        relPath: string,
        mtimeMs: number,
        chunks: ReadonlyArray<{
          chunkIndex: number;
          lineStart: number;
          lineEnd: number;
          textPreview: string;
          vector: Float32Array;
        }>,
        kind?: EmbedChunkKind
      ) => { oldIds: number[]; newIds: number[] }
    >
  >,
  Assert<Equal<EmbedDb["getAllVectors"], () => LegacyEmbedVectorRow[]>>,
  Assert<
    Equal<
      EmbedDb["getSearchRowsByIds"],
      (ids: number[]) => Map<number, Omit<EmbedReceiptSearchHit, "score">>
    >
  >,
  Assert<Equal<EmbedReceiptSearchHit["indexed_mtime_ms"], number>>,
  Assert<Equal<EmbedReceiptSearchHit["indexed_revision"], number>>,
  Assert<Equal<HnswPersistedMeta, ExpectedHnswPersistedMetaV1>>,
  Assert<
    Equal<
      keyof EmbedReceiptSearchHit,
      keyof EmbedSearchHit | "indexed_mtime_ms" | "indexed_revision"
    >
  >,
  Assert<
    Equal<
      HnswModule["hnswResultsToHits"],
      (
        result: { labels: number[]; distances: number[] },
        rowByLabel: ReadonlyMap<number, LegacyHnswRow>
      ) => EmbedSearchHit[]
    >
  >,
  Assert<
    Equal<
      HnswModule["hnswResultsToReceiptHits"],
      (
        result: { labels: number[]; distances: number[] },
        rowByLabel: ReadonlyMap<number, Omit<EmbedReceiptSearchHit, "score">>
      ) => EmbedReceiptSearchHit[]
    >
  >
];
`;

    // Compile all eight causal controls in ONE additional TypeScript program.
    // Each deliberately-invalid declaration stays on its own named line so the
    // assertion below can attribute the expected diagnostic to that contract,
    // rather than accepting the same TS code emitted by an unrelated control.
    const negativeConsumerSource = (): string => `${publicConsumerSource()}
type NegativeLegacyFtsReceiptLeak = Assert<Equal<FtsIndex["search"], (rawQuery: string, opts?: FtsSearchOptions) => FtsReceiptSearchHit[]>>;
type NegativeNullableServerDepsEnabledTools = Assert<Equal<ServerDeps["enabledTools"], Set<string> | null>>;
type NegativeOptionalRevision = Assert<Equal<FtsReceiptSearchHit["indexed_revision"], number | undefined>>;
type NegativeMissingEmbedGeneration = Assert<Equal<EmbedDbOwnedMeta, Omit<EmbedDbOwnedMeta, "instance_uuid" | "mutation_epoch">>>;
type NegativeHnswHelperSwap = Assert<Equal<HnswModule["hnswResultsToHits"], (result: { labels: number[]; distances: number[] }, rowByLabel: ReadonlyMap<number, LegacyHnswRow>) => EmbedReceiptSearchHit[]>>;
type NegativeHnswPersistedMetaV2 = Assert<Equal<HnswPersistedMeta, Omit<ExpectedHnswPersistedMetaV1, "formatVersion"> & { formatVersion: 2; binFile: string; binSha256: string }>>;
declare const negativeUnownedDiscovery: EmbedDbConfigDiscovery;
export const NegativeUnownedVaultRoot: string = negativeUnownedDiscovery.meta.vault_root;
export type NegativeMissingSubpath = typeof import("@oomkapwn/enquire-mcp/fts5-missing");
`;

    const createConsumerHost = (source: string): ts.CompilerHost => {
      const host = ts.createCompilerHost(compilerOptions, true);
      const baseFileExists = host.fileExists.bind(host);
      const baseReadFile = host.readFile.bind(host);
      const baseGetSourceFile = host.getSourceFile.bind(host);
      const baseRealpath = host.realpath?.bind(host);
      host.getCurrentDirectory = () => repoRoot;
      host.fileExists = (fileName) => canonicalPath(fileName) === canonicalVirtualPath || baseFileExists(fileName);
      host.readFile = (fileName) =>
        canonicalPath(fileName) === canonicalVirtualPath ? source : baseReadFile(fileName);
      host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
        canonicalPath(fileName) === canonicalVirtualPath
          ? ts.createSourceFile(fileName, source, languageVersion, true, ts.ScriptKind.TS)
          : baseGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
      if (baseRealpath) {
        host.realpath = (fileName) =>
          canonicalPath(fileName) === canonicalVirtualPath ? virtualConsumerPath : baseRealpath(fileName);
      }
      return host;
    };

    const positiveSource = publicConsumerSource();
    const positiveHost = createConsumerHost(positiveSource);
    for (const [specifier, declarationPath] of publicDeclarations) {
      const resolvedModule = ts.resolveModuleName(
        specifier,
        virtualConsumerPath,
        compilerOptions,
        positiveHost
      ).resolvedModule;
      expect(resolvedModule, `${specifier} must resolve through package.json#exports`).toBeDefined();
      expect(
        canonicalPath(resolvedModule?.resolvedFileName ?? ""),
        `${specifier} must resolve to its public declaration, not src/ or another package copy`
      ).toBe(canonicalPath(declarationPath));
    }
    expect(
      ts.resolveModuleName("@oomkapwn/enquire-mcp/fts5-missing", virtualConsumerPath, compilerOptions, positiveHost)
        .resolvedModule,
      "an unexported self-package subpath must remain unresolved"
    ).toBeUndefined();

    const compileConsumer = (source: string): readonly ts.Diagnostic[] => {
      const program = ts.createProgram({
        rootNames: [virtualConsumerPath],
        options: compilerOptions,
        host: createConsumerHost(source)
      });
      return ts.getPreEmitDiagnostics(program);
    };
    const formatDiagnostics = (diagnostics: readonly ts.Diagnostic[]): string =>
      diagnostics
        .map((diagnostic) => {
          const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
          if (!diagnostic.file || diagnostic.start === undefined) return `TS${diagnostic.code}: ${message}`;
          const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
          return (
            `${path.relative(repoRoot, diagnostic.file.fileName)}:${position.line + 1}:` +
            `${position.character + 1} TS${diagnostic.code}: ${message}`
          );
        })
        .join("\n");

    const positiveDiagnostics = compileConsumer(positiveSource);
    expect(
      positiveDiagnostics.map((diagnostic) => diagnostic.code),
      `public declaration consumer must compile cleanly:\n${formatDiagnostics(positiveDiagnostics)}`
    ).toEqual([]);

    const negativeSource = negativeConsumerSource();
    const negativeDiagnostics = compileConsumer(negativeSource);
    const causalControls = [
      ["NegativeNullableServerDepsEnabledTools", 2344, undefined],
      ["NegativeLegacyFtsReceiptLeak", 2344, undefined],
      ["NegativeOptionalRevision", 2344, undefined],
      ["NegativeMissingEmbedGeneration", 2344, undefined],
      ["NegativeHnswHelperSwap", 2344, undefined],
      ["NegativeHnswPersistedMetaV2", 2344, undefined],
      ["NegativeUnownedVaultRoot", 2339, "Property 'meta' does not exist"],
      ["NegativeMissingSubpath", 2307, "Cannot find module '@oomkapwn/enquire-mcp/fts5-missing'"]
    ] as const;
    const controlsWithLines = causalControls.map(([marker, expectedCode, expectedMessage]) => {
      const markerIndex = negativeSource.indexOf(marker);
      expect(markerIndex, `negative consumer marker ${marker} must be present`).toBeGreaterThanOrEqual(0);
      expect(
        negativeSource.indexOf(marker, markerIndex + marker.length),
        `${marker} must identify exactly one line`
      ).toBe(-1);
      const markerLine = negativeSource.slice(0, markerIndex).split("\n").length - 1;
      return { expectedCode, expectedMessage, marker, markerLine };
    });
    const causalLines = new Set(controlsWithLines.map(({ markerLine }) => markerLine));
    expect(causalLines.size, "all eight negative controls must occupy pairwise-distinct lines").toBe(
      causalControls.length
    );
    expect(
      negativeDiagnostics,
      `negative consumer must emit exactly one diagnostic per causal control:\n` +
        formatDiagnostics(negativeDiagnostics)
    ).toHaveLength(causalControls.length);

    const diagnosticsByLine = new Map<number, ts.Diagnostic[]>();
    for (const diagnostic of negativeDiagnostics) {
      if (diagnostic.file === undefined || diagnostic.start === undefined) {
        throw new Error(`negative consumer emitted an unattributed diagnostic:\n${formatDiagnostics([diagnostic])}`);
      }
      expect(
        canonicalPath(diagnostic.file.fileName),
        `negative diagnostic must belong to the virtual consumer:\n${formatDiagnostics([diagnostic])}`
      ).toBe(canonicalVirtualPath);
      const diagnosticLine = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line;
      expect(
        causalLines.has(diagnosticLine),
        `negative diagnostic escaped the eight causal lines:\n${formatDiagnostics([diagnostic])}`
      ).toBe(true);
      const lineDiagnostics = diagnosticsByLine.get(diagnosticLine) ?? [];
      lineDiagnostics.push(diagnostic);
      diagnosticsByLine.set(diagnosticLine, lineDiagnostics);
    }

    for (const { expectedCode, expectedMessage, marker, markerLine } of controlsWithLines) {
      const attributedDiagnostics = diagnosticsByLine.get(markerLine) ?? [];
      expect(
        attributedDiagnostics.map((diagnostic) => diagnostic.code),
        `${marker} must causally fail on its own virtual-consumer line with TS${expectedCode}:\n` +
          formatDiagnostics(negativeDiagnostics)
      ).toEqual([expectedCode]);
      if (expectedMessage !== undefined) {
        expect(
          ts.flattenDiagnosticMessageText(attributedDiagnostics[0]?.messageText ?? "", "\n"),
          `${marker} must fail for the pinned causal subject`
        ).toContain(expectedMessage);
      }
    }
  }, 60_000);

  // v3.12.0-rc.5 keeps the evidence-bound factual guard from rc.4 while
  // separating the conversion surface from the evidence archive. The broad
  // "#1 Obsidian MCP for AI memory" line is deliberate positioning, not an
  // empirical cross-project metric. Concrete retrieval wins, exclusivity
  // claims and competitor capabilities remain bounded by current evidence.
  // v3.12.0-rc.16 restores the maintainer-requested ✓/✕ matrix without
  // reopening the old unbounded-claim class. Named competitors are allowed for
  // search intent and dated factual contrast; competitor CTAs remain forbidden.
  // Every ✕ means the COMPLETE composite row was not documented on the pinned
  // public snapshot, not that every sub-feature is absent.
  it("TOP-1 positioning stays promotional while factual claims stay bounded (v3.12.0-rc.16)", async () => {
    const comparisonMd = await read("docs/COMPARISON.md");
    // Find any "reranker (BGE, N models)" form — should be ZERO matches post-3.7.15.
    const flatCount = /reranker\s*\(BGE\s*,?\s*\d+\s*models?\)/i.exec(comparisonMd);
    expect(
      flatCount,
      "COMPARISON.md reranker row uses stale 'BGE, N models' framing — use the v3.7.12 L4 honest form 'BGE verified end-to-end' instead"
    ).toBeNull();

    const unboundedPatterns = [
      /\bbest-in-class retrieval\b/i,
      /\bsix features no other Obsidian(?:-| )MCP\b/i,
      /\bno other Obsidian(?:-| )MCP\b/i,
      /\bthe only Obsidian(?:-| )MCP\b/i,
      /\bonly enquire-mcp (?:does|has)\b/i,
      /\btop-1 by retrieval quality\b/i,
      /\bthe only local memory layer\b/i
    ] as const;
    const findUnboundedClaim = (text: string): string | null => {
      for (const pattern of unboundedPatterns) {
        const match = pattern.exec(text);
        if (match) return match[0];
      }
      return null;
    };
    const competitorCtaPatterns = [
      /\b(?:choose|pick|try|install|switch to|use)\s+(?:Smart Connections|Obsidian Hybrid Search|Vault Cortex)\b/i,
      /\bwhen to (?:choose|pick|use) (?:a competitor|something else|an alternative)\b/i,
      /\bbetter off with (?:Smart Connections|Obsidian Hybrid Search|Vault Cortex)\b/i
    ] as const;
    const findCompetitorCta = (text: string): string | null => {
      for (const pattern of competitorCtaPatterns) {
        const match = pattern.exec(text);
        if (match) return match[0];
      }
      return null;
    };
    const competitorRepoLinks = [
      "github.com/brianpetro/obsidian-smart-connections",
      "github.com/flowing-abyss/obsidian-hybrid-search",
      "github.com/cyanheads/obsidian-mcp-server",
      "github.com/aliasunder/vault-cortex"
    ] as const;

    const currentSurfaces = [
      ...PUBLIC_READMES,
      "ROADMAP.md",
      "docs/api.md",
      "docs/benchmarks.md",
      "docs/COMPARISON.md",
      "docs/http-transport.md",
      "docs/QUICKSTART.md",
      "examples/README.md",
      "assets/social-preview.svg",
      "scripts/repo-setup.sh",
      "src/cli.ts",
      "src/eval.ts",
      "src/pdf.ts",
      "src/tool-registry.ts",
      "src/tools/media.ts",
      "src/tools/search.ts"
    ] as const;
    for (const surface of currentSurfaces) {
      const current = await read(surface);
      expect(
        findUnboundedClaim(current),
        `${surface} carries an unbounded comparative claim; use a dated/pinned evidence boundary`
      ).toBeNull();
    }

    for (const readme of PUBLIC_READMES) {
      const markdown = await read(readme);
      expect(markdown, `${readme} must expose the stable TOP-1 proof anchor`).toContain('<a id="why-number-one"></a>');
      expect(findCompetitorCta(markdown), `${readme} contains a competitor CTA instead of factual contrast`).toBeNull();
      for (const repoLink of competitorRepoLinks) {
        expect(markdown, `${readme} links visitors directly to competitor repo ${repoLink}`).not.toContain(repoLink);
      }
    }

    const acquisitionSurfaces = [
      "docs/COMPARISON.md",
      "examples/README.md",
      "ROADMAP.md",
      "src/prompts.ts",
      "src/tool-registry.ts"
    ] as const;
    for (const surface of acquisitionSurfaces) {
      const current = await read(surface);
      expect(findCompetitorCta(current), `${surface} contains a competitor CTA`).toBeNull();
    }
    const readme = await read("README.md");
    const quickstart = await read("docs/QUICKSTART.md");
    const packageVersion = (JSON.parse(await read("package.json")) as { version: string }).version;
    const mcpbVersionProblems = (markdown: string, version: string): string[] => {
      const problems: string[] = [];
      if (!hasExactReleaseTag(markdown, version)) problems.push("release tag drift");
      if (!markdown.includes(`enquire-mcp-basic-${version}.mcpb`)) problems.push("asset filename drift");
      // v4 PR A: the Full archive is the second acquisition path and must be
      // named on the same surfaces as the Basic bundle. The published
      // v4.0.0-rc.9 release predates it, so the surfaces name the version
      // placeholder instead of an exact file that no release carries yet.
      if (!markdown.includes("enquire-mcp-full-<version>.tgz")) problems.push("full archive filename drift");
      return problems;
    };
    expect(mcpbVersionProblems(readme, packageVersion)).toEqual([]);
    expect(mcpbVersionProblems(quickstart, packageVersion)).toEqual([]);
    // rc.7 extra-phase: acquisition docs must not advertise any of the three
    // tagged-but-unpublished predecessors. The arity-18 NEGATIVE below binds
    // the live package.json version: the stable `4.0.0` string occurs 18 times
    // in the English README, inside the current-release links and asset names
    // and inside the retained `4.0.0-rc.9` / `4.0.0-rc.3` references.
    expect(readme).not.toContain("/releases/tag/v4.0.0-rc.4");
    expect(quickstart).not.toContain("/releases/tag/v4.0.0-rc.4");
    expect(readme).not.toContain("/releases/tag/v4.0.0-rc.5");
    expect(quickstart).not.toContain("/releases/tag/v4.0.0-rc.5");
    expect(readme).not.toContain("/releases/tag/v4.0.0-rc.6");
    expect(quickstart).not.toContain("/releases/tag/v4.0.0-rc.6");
    const hnswSource = await read("src/hnsw.ts");
    const currentHnswFormat = /const HNSW_META_FORMAT_VERSION = (\d+);/u.exec(hnswSource)?.[1];
    expect(currentHnswFormat).toBe("4");
    const hnswFormatProblems = (text: string, format: string): string[] => {
      const problems: string[] = [];
      if (!new RegExp(`\\bformat(?:-| )${format}\\b`, "u").test(text)) problems.push("missing current format");
      if (format !== "3" && /\bformat(?:-| )3\b/u.test(text)) problems.push("stale format-3 claim");
      return problems;
    };
    expect(hnswFormatProblems("compact format-4 pointer", "4")).toEqual([]);
    expect(hnswFormatProblems("compact format-3 pointer", "4")).toEqual([
      "missing current format",
      "stale format-3 claim"
    ]);
    const hnswSourceRebuildProblems = (text: string): string[] =>
      text.includes("A legacy format-1/format-2/format-3 pointer requires a fail-soft rebuild")
        ? []
        : ["source loader docs must classify format 1/2/3 as rebuild-only"];
    expect(hnswSourceRebuildProblems(hnswSource)).toEqual([]);
    expect(hnswSourceRebuildProblems("A legacy format-1/format-2 pointer requires a fail-soft rebuild")).toEqual([
      "source loader docs must classify format 1/2/3 as rebuild-only"
    ]);
    for (const surface of ["STABILITY.md", "SECURITY.md", "docs/api.md", "llms.txt", "llms-ctx.txt"] as const) {
      expect(hnswFormatProblems(await read(surface), currentHnswFormat ?? "missing"), surface).toEqual([]);
    }
    expect(mcpbVersionProblems(replaceAllExactly(readme, packageVersion, "0.0.0-stale", 18), packageVersion)).toEqual([
      "release tag drift",
      "asset filename drift"
    ]);
    // An rc tag URL contains the stable tag URL as a prefix, so a surface that only
    // carries the rc tag must still be reported as stable-tag drift.
    const rcTagOnly = replaceAllExactly(
      readme,
      `/releases/tag/v${packageVersion})`,
      `/releases/tag/v${packageVersion}-rc.9)`,
      2
    );
    expect(rcTagOnly).not.toBe(readme);
    expect(mcpbVersionProblems(rcTagOnly, packageVersion)).toContain("release tag drift");
    // A build-metadata, path-continuation, percent-encoded or sub-delimiter suffix must not
    // pass as the stable tag, and the bare stable tag must still pass.
    for (const suffix of ["+build", "/other", "%2Drc.9", ",other", ";other", "!other"]) {
      const suffixed = `/releases/tag/v${packageVersion}${suffix}`;
      expect(hasExactReleaseTag(suffixed, packageVersion), suffixed).toBe(false);
    }
    expect(hasExactReleaseTag(`/releases/tag/v${packageVersion})`, packageVersion)).toBe(true);
    expect(hasExactReleaseTag(`/releases/tag/v${packageVersion}`, packageVersion)).toBe(true);
    // The Full archive is named by placeholder, so its own NEGATIVE control renames the
    // placeholder instead of the version.
    expect(
      mcpbVersionProblems(
        replaceAllExactly(readme, "enquire-mcp-full-<version>.tgz", "enquire-mcp-full-0.0.0-stale.tgz", 2),
        packageVersion
      )
    ).toEqual(["full archive filename drift"]);
    expect(readme).toContain("| Complete leadership standard | **enquire-mcp** | Smart Connections");
    expect(readme).toContain("✅ = the complete row is built in");
    expect(readme).toContain("[competitive evidence](./docs/COMPARISON.md#dated-competitive-evidence)");

    expect(comparisonMd).toContain("# Why enquire-mcp is the #1 Obsidian MCP");
    expect(comparisonMd).toContain("### Dated competitive evidence");
    expect(comparisonMd).toContain("Reviewed and repinned **2026-07-30** against public README snapshots:");
    for (const sha of [
      "55bd2d66a318596b91996a61405f4172d6d1f001",
      "5f97a11850eaf196c0dc5a537b781091e03ba13f",
      "9e9861be17395e942ee7aac3b3607cf9dc4d97b2",
      "7681b59ca6eab49c531bc7ae388af007907c98a1"
    ]) {
      expect(comparisonMd, `COMPARISON.md is missing pinned competitor snapshot ${sha}`).toContain(sha);
    }
    expect(comparisonMd).toContain("The grounded answer is:");
    expect(comparisonMd).toContain("Source: 99_Daily/2026-05-02.md");

    const launchMatch = /<!-- launch-kit:start -->([\s\S]*?)<!-- launch-kit:end -->/.exec(comparisonMd);
    expect(launchMatch, "COMPARISON.md must carry the bounded launch and directory kit").not.toBeNull();
    const launchKit = launchMatch?.[1] ?? "";
    for (const marker of [
      "This is prepared acquisition copy, not evidence that a listing has already",
      "Fresh, cited AI memory from your Obsidian vault",
      "freshness-aware, cited AI memory",
      "read-only by default",
      "Dataview-style LIST/TABLE",
      "supported Base filters",
      "separate trust boundary",
      "Copy-ready community launch",
      "vault-note mutation tools",
      "usefulness-feedback sidecar",
      "canonical absolute",
      "ISO timestamps",
      "CLI defaults to `serve`",
      "configuration without `--vault` is not working"
    ]) {
      expect(launchKit, `launch kit missing ${marker}`).toContain(marker);
    }
    for (const proofLink of [
      "https://github.com/oomkapwn/enquire-mcp/blob/main/docs/QUICKSTART.md",
      "https://github.com/oomkapwn/enquire-mcp/blob/main/docs/benchmarks.md",
      "https://github.com/oomkapwn/enquire-mcp/blob/main/SECURITY.md",
      "https://oomkapwn.github.io/enquire-mcp/"
    ]) {
      expect(launchKit, `launch kit missing proof/activation link ${proofLink}`).toContain(proofLink);
    }
    // v4 PR A: the launch kit may no longer carry a retired npm dist-tag, so the
    // canonical runtime assertion pins the channel-free invocation shape and the
    // GitHub Release URL instead of an npx package spec.
    const canonicalRuntime = '"serve", "--vault", "/absolute/path/to/vault"';
    const hasCanonicalRuntime = (text: string): boolean => text.includes(canonicalRuntime);
    expect(hasCanonicalRuntime(launchKit)).toBe(true);
    expect(hasCanonicalRuntime(replaceExactly(launchKit, ', "--vault", "/absolute/path/to/vault"', "", 1))).toBe(false);
    // The launch kit must point at this repository's stable release, so both links are
    // counted as complete canonical URLs; the controls re-point them at the published rc
    // tag, drift one link only, and move both links to a foreign host.
    const canonicalTag = `https://github.com/oomkapwn/enquire-mcp/releases/tag/v${packageVersion}`;
    const rcCanonicalTag = `${canonicalTag}-rc.9`;
    expect(canonicalReleaseUrlCount(launchKit, packageVersion)).toBe(2);
    const rcLaunchKit = replaceAllExactly(launchKit, canonicalTag, rcCanonicalTag, 2);
    expect(rcLaunchKit).not.toBe(launchKit);
    expect(canonicalReleaseUrlCount(rcLaunchKit, packageVersion)).toBe(0);
    const singleDriftLaunchKit = replaceExactly(launchKit, canonicalTag, rcCanonicalTag, 2);
    expect(canonicalReleaseUrlCount(singleDriftLaunchKit, packageVersion)).toBe(1);
    const foreignLaunchKit = replaceAllExactly(
      launchKit,
      "https://github.com/oomkapwn/enquire-mcp/releases/tag/",
      "https://example.invalid/repo/releases/tag/",
      2
    );
    expect(canonicalReleaseUrlCount(foreignLaunchKit, packageVersion)).toBe(0);
    expect(launchKit).not.toMatch(/@(?:rc|latest)\b/iu);
    expect("@oomkapwn/enquire-mcp@latest serve", "the retired dist-tag ban must match the known bad shape").toMatch(
      /@(?:rc|latest)\b/iu
    );
    expect(launchKit).not.toContain("omits either `serve` or `--vault`");
    expect(launchKit).not.toContain("Writes are disabled by default and require an explicit `--enable-write`");
    for (const privateOperation of [
      "$39",
      "Publisher checklist",
      "personal author attestation",
      "Local-marketplace copy after the MCPB gate"
    ]) {
      expect(launchKit, `public launch kit leaked private operation: ${privateOperation}`).not.toContain(
        privateOperation
      );
    }

    const findLaunchOverclaim = (text: string): string | null => {
      const patterns = [
        /\b(?:all|your) data never leaves (?:the|your) (?:device|computer|machine)\b/i,
        /\b100% private\b/i,
        /\bfull (?:Dataview|(?:Obsidian )?Bases) compatibility\b/i,
        /\bofficial(?:ly)? (?:endorsed|approved) by (?:Obsidian|Anthropic)\b/i,
        /\bone-click install (?:is )?(?:available|shipped|live|ready|now)\b/i,
        /\bworks with every AI agent\b/i
      ] as const;
      for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (match) return match[0];
      }
      return null;
    };
    expect(findLaunchOverclaim(launchKit)).toBeNull();
    expect(findLaunchOverclaim("Your data never leaves your machine.")).toBe("Your data never leaves your machine");
    expect(findLaunchOverclaim("100% private.")).toBe("100% private");
    expect(findLaunchOverclaim("Full Dataview compatibility.")).toBe("Full Dataview compatibility");
    expect(findLaunchOverclaim("Officially endorsed by Obsidian.")).toBe("Officially endorsed by Obsidian");
    expect(findLaunchOverclaim("One-click install is available now.")).toBe("One-click install is available");
    expect(findLaunchOverclaim("Works with every AI agent.")).toBe("Works with every AI agent");

    const unsupportedPerformancePatterns = [
      /\bmillion-chunk\b/i,
      /\bat any scale\b/i,
      /\bsub-10ms\b/i,
      /<\s*100ms always\b/i,
      /\balways under 100ms\b/i
    ] as const;
    const findUnsupportedPerformanceClaim = (text: string): string | null => {
      for (const pattern of unsupportedPerformancePatterns) {
        const match = pattern.exec(text);
        if (match) return match[0];
      }
      return null;
    };
    const performanceClaimSurfaces = [
      ...PUBLIC_READMES,
      "CITATION.cff",
      "CONTRIBUTING.md",
      "docs/api.md",
      "docs/QUICKSTART.md",
      "docs/COMPARISON.md",
      "examples/README.md",
      "examples/claude-desktop-hybrid.json",
      "llms.txt",
      "scripts/inject-jsonld.mjs",
      "scripts/run-benchmarks.mjs",
      "src/cli-help.ts",
      "src/cli.ts",
      "src/embed-db.ts",
      "src/fts5.ts",
      "src/hnsw.ts",
      "src/server.ts",
      "src/tool-registry.ts",
      "src/tools/search.ts"
    ] as const;
    for (const surface of performanceClaimSurfaces) {
      const current = await read(surface);
      expect(
        findUnsupportedPerformanceClaim(current),
        `${surface} carries an unbounded performance claim; publish a corpus + hardware + command instead`
      ).toBeNull();
    }

    // NEGATIVE control: the analyzer must catch the exact stale claim class.
    expect(findUnboundedClaim("No other Obsidian-MCP currently ships remote HTTP.")).toBe("No other Obsidian-MCP");
    // NEGATIVE control: the front-page analyzer must catch a competitor CTA.
    expect(findCompetitorCta("Choose Smart Connections for this instead.")).toBe("Choose Smart Connections");
    // POSITIVE control: a pinned factual contrast is allowed.
    expect(
      findCompetitorCta("Smart Connections was reviewed at a pinned public commit; this row covers its MCP surface.")
    ).toBeNull();
    // POSITIVE control: the broad product credential is intentionally allowed.
    expect(findUnboundedClaim("The #1 Obsidian MCP for AI memory.")).toBeNull();
    // POSITIVE control: bounded point-in-time language is intentionally allowed.
    expect(
      findUnboundedClaim(
        "Among the pinned 2026-07-24 sources, OHS does not document direct PDF extraction; verify its current tree."
      )
    ).toBeNull();
    // NEGATIVE controls: the performance analyzer catches each deleted claim class.
    expect(findUnsupportedPerformanceClaim("sub-10ms top-K")).toBe("sub-10ms");
    expect(findUnsupportedPerformanceClaim("HNSW stays fast at any scale")).toBe("at any scale");
    expect(findUnsupportedPerformanceClaim("a BM25 query is always under 100ms")).toBe("always under 100ms");
    // POSITIVE control: a bounded, corpus-specific observation remains publishable.
    expect(findUnsupportedPerformanceClaim("50–100ms BM25 top-10 at 1,771 chunks / 368 files in issue #10")).toBeNull();

    // v4.0.0-rc.2 — the first MCPB documentation pass added version, tool,
    // prompt, runtime, asset, and publication-status claims across the public
    // surfaces, while the original guard covered only README.md + QUICKSTART.
    // Pin the whole class to mcpb/manifest.json and keep explicit mutations so
    // a future version bump or pre-release handoff cannot silently drift again.
    const manifest = JSON.parse(await read("mcpb/manifest.json")) as {
      version?: unknown;
      tools?: unknown[];
      prompts?: unknown[];
      compatibility?: { runtimes?: { node?: unknown } };
    };
    expect(typeof manifest.version).toBe("string");
    expect(Array.isArray(manifest.tools)).toBe(true);
    expect(Array.isArray(manifest.prompts)).toBe(true);
    expect(typeof manifest.compatibility?.runtimes?.node).toBe("string");
    const contract: McpbDocumentationContract = {
      version: manifest.version as string,
      toolCount: manifest.tools?.length ?? -1,
      promptCount: manifest.prompts?.length ?? -1,
      nodeFloor: manifest.compatibility?.runtimes?.node as string
    };
    const surfaces: ReadonlyArray<Readonly<{ file: string; expectations: McpbDocumentationExpectations }>> = [
      ...PUBLIC_READMES.map((file) => ({
        file,
        expectations: { assetFilename: true, releaseTag: true }
      })),
      {
        file: "docs/QUICKSTART.md",
        expectations: { assetFilename: true, releaseTag: true }
      },
      { file: "SECURITY.md", expectations: { assetFilename: false, releaseTag: false } },
      { file: "STABILITY.md", expectations: { assetFilename: true, releaseTag: false } },
      { file: "ROADMAP.md", expectations: { assetFilename: false, releaseTag: false } },
      { file: "llms.txt", expectations: { assetFilename: true, releaseTag: true } },
      { file: "llms-ctx.txt", expectations: { assetFilename: true, releaseTag: true } }
    ];
    for (const surface of surfaces) {
      expect(
        mcpbDocumentationProblems(await read(surface.file), contract, surface.expectations),
        `${surface.file} MCPB contract drifted from mcpb/manifest.json`
      ).toEqual([]);
    }
    // docs/COMPARISON.md and site/index.html carry release links but not the full MCPB
    // contract, so each counts its canonical stable links with its own negative controls.
    expect(canonicalReleaseUrlCount(comparisonMd, contract.version)).toBe(2);
    const rcComparison = replaceAllExactly(comparisonMd, canonicalTag, rcCanonicalTag, 2);
    expect(rcComparison).not.toBe(comparisonMd);
    expect(canonicalReleaseUrlCount(rcComparison, contract.version)).toBe(0);
    const singleDriftComparison = replaceExactly(comparisonMd, canonicalTag, rcCanonicalTag, 2);
    expect(canonicalReleaseUrlCount(singleDriftComparison, contract.version)).toBe(1);
    const siteHtml = await read("site/index.html");
    expect(canonicalReleaseUrlCount(siteHtml, contract.version)).toBe(1);
    const rcSite = replaceExactly(siteHtml, `${canonicalTag}"`, `${rcCanonicalTag}"`, 1);
    expect(rcSite).not.toBe(siteHtml);
    expect(canonicalReleaseUrlCount(rcSite, contract.version)).toBe(0);

    const english = await read("README.md");
    const fullExpectations = { assetFilename: true, releaseTag: true } as const;
    const staleVersion = replaceAllExactly(english, contract.version, "0.0.0-stale", 18);
    expect(staleVersion).not.toBe(english);
    expect(mcpbDocumentationProblems(staleVersion, contract, fullExpectations)).toEqual(
      expect.arrayContaining(["MCPB version drift", "MCPB release tag drift", "MCPB asset filename drift"])
    );
    // An rc tag URL contains the stable tag URL as a prefix, so a surface that only
    // carries the rc tag must still be reported as stable-tag drift.
    const rcTagDocs = replaceAllExactly(
      english,
      `/releases/tag/v${contract.version})`,
      `/releases/tag/v${contract.version}-rc.9)`,
      2
    );
    expect(rcTagDocs).not.toBe(english);
    expect(mcpbDocumentationProblems(rcTagDocs, contract, fullExpectations)).toContain("MCPB release tag drift");
    const staleTools = replaceExactly(english, "**13 read-only tools**", "**12 read-only tools**", 1);
    expect(staleTools).not.toBe(english);
    expect(mcpbDocumentationProblems(staleTools, contract, fullExpectations)).toContain("MCPB tool count drift");
    const stalePrompts = replaceExactly(english, "**0 prompts**", "**1 prompt**", 1);
    expect(stalePrompts).not.toBe(english);
    expect(mcpbDocumentationProblems(stalePrompts, contract, fullExpectations)).toContain("MCPB prompt count drift");
    // v4 PR A: the quick-start comment and the Basic paragraph both name the Node floor, and the
    // detector reads every MCPB-mentioning region, so the control must drift both occurrences.
    const staleNode = replaceAllExactly(english, "Node.js 22.13", "Node.js 22.12", 2);
    expect(staleNode).not.toBe(english);
    expect(mcpbDocumentationProblems(staleNode, contract, fullExpectations)).toContain("MCPB Node floor drift");
    // v4 PR A: the English README names the bundle in six places (banner, TL;DR, quick start, Basic
    // section, releases table, channel note), so the control must drift every occurrence.
    const staleStatus = replaceAllExactly(english, "MCPB Basic", "Planned MCPB Basic static checkpoint", 6);
    expect(staleStatus).not.toBe(english);
    expect(mcpbDocumentationProblems(staleStatus, contract, fullExpectations)).toContain(
      "stale MCPB publication status"
    );
  });

  // v3.7.14 F4 — close the "Hardcoded counts in docs without an invariant"
  // anti-pattern (Rule since v3.5.9). v3.7.13 M5 bumped the README+CLAUDE.md
  // "N required CI gates" claim from 7 → 8 manually, but no test gated it
  // against the actual release-workflow REQUIRED regex. If a 9th gate gets
  // added to .github/workflows/release.yml later, the public claims will
  // drift again — same recurring class as v3.5.9.
  //
  // This invariant counts pipe-separated entries in the release.yml REQUIRED
  // regex (the canonical authoritative source: it's what actually blocks an
  // npm publish) and asserts every "**N required** ... CI gates" claim in
  // README + CLAUDE.md matches.
  it("'N release-required CI checks' claims match release.yml REQUIRED regex count", async () => {
    const releaseYml = await read(".github/workflows/release.yml");
    // Match the REQUIRED="lint|test \(22\)|...|docs" assignment. Count
    // pipe-delimited entries.
    const reqMatch = /REQUIRED="([^"]+)"/.exec(releaseYml);
    expect(reqMatch, 'release.yml must declare a REQUIRED="...|..." regex').not.toBeNull();
    if (!reqMatch) return;
    const required = reqMatch[1] ?? "";
    const actualCount = required.split("|").length;

    // Cross-check the REQ_COUNT variable in the same workflow agrees with the
    // regex (these are set independently and have drifted before — this is the
    // structural double-source-of-truth guard).
    const reqCountMatch = /REQ_COUNT=(\d+)/.exec(releaseYml);
    expect(reqCountMatch, "release.yml must declare REQ_COUNT=N").not.toBeNull();
    if (reqCountMatch) {
      const declaredCount = Number.parseInt(reqCountMatch[1] ?? "0", 10);
      expect(
        declaredCount,
        `release.yml REQ_COUNT=${declaredCount} but REQUIRED regex has ${actualCount} entries`
      ).toBe(actualCount);
    }

    // Now assert every "**N required**" / "**N release-required**" claim in
    // README + CLAUDE.md matches the actual count.
    for (const file of ["README.md", "CLAUDE.md"]) {
      const body = await read(file);
      const claims = [...body.matchAll(/\*\*?(\d+)\*?\*?\s+(?:release-)?required\b/g)];
      for (const m of claims) {
        const claimed = Number.parseInt(m[1] ?? "0", 10);
        expect(
          claimed,
          `${file}: "${m[0]}" claims ${claimed} required gates but release.yml REQUIRED has ${actualCount}`
        ).toBe(actualCount);
      }
    }
  });

  it("public-truth posture matches runtime/workflow evidence across every published surface (v3.11.7-rc.3)", async () => {
    const releaseYml = await read(".github/workflows/release.yml");
    const requiredMatch = /REQUIRED="([^"]+)"/.exec(releaseYml);
    expect(requiredMatch, 'release.yml must declare REQUIRED="..."').not.toBeNull();
    const releaseRequired = (requiredMatch?.[1] ?? "").split("|").filter(Boolean).length;
    expect(releaseRequired).toBe(13);

    // Live branch-protection snapshot re-derived with `gh api` on 2026-08-21.
    // External settings are intentionally date-stamped; this invariant keeps
    // every public translation on one snapshot instead of pretending the
    // number can be derived from tracked workflow YAML.
    const branchProtected = 13;
    const actualTests = await countActualTests();
    const embeddings = await read("src/embeddings.ts");
    const aliasMatch = /DEFAULT_RERANKER_ALIAS\s*=\s*"([^"]+)"/.exec(embeddings);
    expect(aliasMatch, "src/embeddings.ts must declare DEFAULT_RERANKER_ALIAS").not.toBeNull();
    const defaultReranker = aliasMatch?.[1] ?? "";
    expect(defaultReranker).toBe("rerank-bge");

    for (const file of PUBLIC_READMES) {
      const markdown = await read(file);
      expect(
        publicCiPostureProblems(markdown, releaseRequired, branchProtected, actualTests),
        `${file} CI posture drift`
      ).toEqual([]);
      expect(publicTestCommandProblems(markdown, actualTests), `${file} npm test command drift`).toEqual([]);
      expect(hybridTemplateInstructionProblems(markdown), `${file} hybrid template instruction drift`).toEqual([]);
      expect(
        rerankerLanguagePostureProblems(markdown, defaultReranker),
        `${file} embedder/reranker language posture drift`
      ).toEqual([]);
      expect(networkFaqPostureProblems(markdown), `${file} network-download posture drift`).toEqual([]);

      const markdownLines = markdown.split("\n");
      const ciTableRows = markdownLines
        .map((line, index) => ({ index, line }))
        .filter(({ line }) => line.startsWith("| **") && line.includes("CI"));
      expect(ciTableRows, `${file} must carry exactly two CI posture table rows`).toHaveLength(2);

      const ciRowBlock = ciTableRows.map(({ line }) => line).join("\n");
      const expectedCiCountOccurrences = file === "README.ar.md" ? 4 : 5;
      const inflatedCiRowBlock = replaceIntegerAllExactly(
        replaceIntegerAllExactly(ciRowBlock, actualTests, `1${actualTests}`, 1),
        releaseRequired,
        `1${releaseRequired}`,
        expectedCiCountOccurrences
      );
      const inflatedCiRows = inflatedCiRowBlock.split("\n");
      expect(inflatedCiRows, `${file} CI mutation must preserve the two-row shape`).toHaveLength(2);
      expect(
        inflatedCiRows.filter((line, index) => line !== ciTableRows[index]?.line),
        `${file} CI mutation must replace both selected rows`
      ).toHaveLength(2);

      const ciRowsByIndex = new Map(
        ciTableRows.map(({ index }, rowIndex) => [index, inflatedCiRows[rowIndex] ?? ""] as const)
      );
      expect(ciRowsByIndex.size, `${file} CI mutation must reconstruct exactly two rows`).toBe(2);
      const inflatedCiCounts = markdownLines.map((line, index) => ciRowsByIndex.get(index) ?? line).join("\n");
      expect(
        publicCiPostureProblems(inflatedCiCounts, releaseRequired, branchProtected, actualTests).length,
        `${file} exact-count detector must reject digit-prefixed lookalikes`
      ).toBeGreaterThan(0);

      const summaryRow = ciTableRows[0]?.line ?? "";
      const branchCountIndex = summaryRow.lastIndexOf(String(branchProtected));
      expect(branchCountIndex, `${file} summary must expose a distinct branch-protected count`).toBeGreaterThan(-1);
      const staleSummaryRow = `${summaryRow.slice(0, branchCountIndex)}7${summaryRow.slice(
        branchCountIndex + String(branchProtected).length
      )}`;
      const staleBranchCounts = markdownLines
        .map((line, index) => (index === ciTableRows[0]?.index ? staleSummaryRow : line))
        .join("\n");
      expect(
        publicCiPostureProblems(staleBranchCounts, releaseRequired, branchProtected, actualTests).length,
        `${file} branch-protection detector must reject the previous live snapshot count`
      ).toBeGreaterThan(0);
    }

    // Bug-discriminating negatives: the exact pre-fix classes must be rejected.
    const staleCi =
      "| **1604 unit tests · 9 required + 5 advisory CI gates per PR** |\n" +
      "| **CI** | **9 required** branch-protection gates: (1) lint, (5) audit. **5 advisory**. |";
    expect(publicCiPostureProblems(staleCi, 9, 7, actualTests).length).toBeGreaterThan(0);
    expect(publicTestCommandProblems("npm test # 1604 tests, ~12s", actualTests).length).toBeGreaterThan(0);
    expect(
      hybridTemplateInstructionProblems(
        "Drop [`examples/claude-desktop-hybrid.json`](./examples/claude-desktop-hybrid.json) into the config; edit the vault path."
      ).length
    ).toBeGreaterThan(0);
    const staleReranker =
      "**Languages?** Default `paraphrase-multilingual-MiniLM-L12-v2` (50+ languages). Multilingual cross-encoder.";
    expect(rerankerLanguagePostureProblems(staleReranker, defaultReranker).length).toBeGreaterThan(0);
    expect(
      networkFaqPostureProblems(
        "**Data sent anywhere?** Only on `enquire-mcp install-model`. serve mode never makes outbound HTTP."
      ).length
    ).toBeGreaterThan(0);

    for (const file of ["docs/http-transport.md", "examples/chatgpt-actions.md"]) {
      expect(tokenRedirectParentProblems(await read(file)), `${file} token redirect parent drift`).toEqual([]);
    }
    const missingTokenParent = ["```bash", "enquire-mcp gen-token > ~/.config/enquire/token", "```"].join("\n");
    expect(tokenRedirectParentProblems(missingTokenParent).length).toBeGreaterThan(0);
    const lateTokenParent = [
      "```bash",
      "enquire-mcp gen-token > ~/.config/enquire/token",
      "mkdir -p ~/.config/enquire",
      "```"
    ].join("\n");
    expect(tokenRedirectParentProblems(lateTokenParent).length).toBeGreaterThan(0);
    const readyTokenParent = [
      "```bash",
      "mkdir -p ~/.config/enquire",
      "enquire-mcp gen-token > ~/.config/enquire/token",
      "```"
    ].join("\n");
    expect(tokenRedirectParentProblems(readyTokenParent)).toEqual([]);

    const httpTransport = await read("src/http-transport.ts");
    const drainMatch = /const DELETE_DRAIN_MS = (\d+);/.exec(httpTransport);
    expect(drainMatch, "http-transport.ts must declare DELETE_DRAIN_MS").not.toBeNull();
    const drainMs = Number.parseInt(drainMatch?.[1] ?? "0", 10);
    const security = await read("SECURITY.md");
    expect(statefulSecurityPostureProblems(security, drainMs)).toEqual([]);
    const staleSecurity = [
      "### Stateful sessions",
      "- **Idle eviction.** A periodic sweep terminates idle transports.",
      "- **Explicit termination.** DELETE tears down the transport immediately. Repeat DELETE returns 404, not 500.",
      "### Observability"
    ].join("\n");
    expect(statefulSecurityPostureProblems(staleSecurity, drainMs).length).toBeGreaterThan(0);

    const apiMd = await read("docs/api.md");
    const pkg = JSON.parse(await read("package.json")) as { version?: string; files?: string[] };
    const previewVersion = pkg.version ?? "";
    expect(stableApiLabelProblems(apiMd, previewVersion)).toEqual([]);
    const allowedPreviewLabel = `v${previewVersion}`;
    const stalePreviewLabel = "v0.0.0-rc.9";
    const otherwiseValidApiFixture = [
      "Version labels below identify the first stable release.",
      ...["doctor", "setup", "configure", "first-run", "eval", "eval-compare", "install-model"].map(
        (command, index) =>
          `| \`${command}\` | ${allowedPreviewLabel} preview${index === 0 ? `; ${stalePreviewLabel}` : ""} |`
      )
    ].join("\n");
    expect(stableApiLabelProblems(otherwiseValidApiFixture, previewVersion)).toEqual([
      `unexpected prerelease labels remain: ${stalePreviewLabel}`
    ]);
    // A stable version needs no preview marker at all, and no row may keep a
    // retired npm dist-tag label.
    const stableApiFixture = [
      "Version labels below identify the first stable release.",
      ...["doctor", "setup", "configure", "first-run", "eval", "eval-compare", "install-model"].map(
        (command) => `| \`${command}\` | v4.0.0 stable |`
      )
    ].join("\n");
    expect(stableApiLabelProblems(stableApiFixture, "4.0.0")).toEqual([]);
    const stableApiFixtureWithRetiredDistTag = [
      "Version labels below identify the first stable release.",
      "| `doctor` | v4.0.0 `@latest` stable |",
      ...["setup", "configure", "first-run", "eval", "eval-compare", "install-model"].map(
        (command) => `| \`${command}\` | v4.0.0 stable |`
      )
    ].join("\n");
    expect(stableApiLabelProblems(stableApiFixtureWithRetiredDistTag, "4.0.0")).toContain(
      "row retains a retired npm dist-tag marker: | `doctor` | v4.0.0 `@latest` stable |"
    );
    expect(packagedMarkdownLinkProblems(apiMd, "docs/api.md", pkg.files ?? [])).toEqual([]);
    expect(
      packagedMarkdownLinkProblems("[eval](EVALUATION.md)", "docs/api.md", ["docs/api.md"]).length,
      "the packaged-link detector must reject an omitted relative target"
    ).toBeGreaterThan(0);

    for (const file of ["docs/QUICKSTART.md", "examples/claude-desktop-hybrid.json"]) {
      expect(measuredRerankerClaimProblems(await read(file)), `${file} measured reranker claim drift`).toEqual([]);
    }
    expect(measuredRerankerClaimProblems("+24.7 MRR")).toContain("missing measured +15.5 NDCG@10");
    expect(measuredRerankerClaimProblems("+15.5 NDCG@10")).toContain("missing measured +24.7 MRR");
    expect(measuredRerankerClaimProblems("+5-10 NDCG@10 typical; +15.5 NDCG@10; +24.7 MRR")).toContain(
      "stale +5-10 NDCG estimate"
    );
    const hybridExample = await read("examples/claude-desktop-hybrid.json");
    expect(hybridExamplePackageIdentityProblems(hybridExample, previewVersion)).toEqual([]);
    expect(
      hybridExamplePackageIdentityProblems(
        replaceExactly(hybridExample, '"--watch"', '"--wrong-flag"', 1),
        previewVersion
      )
    ).toContain("runtime args do not exactly match the hybrid-live tier");
    expect(
      hybridExamplePackageIdentityProblems(
        '{"_comment_setup":"enquire-mcp setup; enquire-mcp install-model; enquire-mcp doctor","mcpServers":{"enquire":{"command":"npx","args":["-y","@oomkapwn/enquire-mcp@rc","serve"]}}}',
        previewVersion
      ).length,
      "the package-identity detector must reject the former global-preflight/npx-runtime split"
    ).toBeGreaterThan(0);
    const cliSource = await read("src/cli.ts");
    const indexSource = await read("src/index.ts");
    expect(setupCompletionIdentityProblems(cliSource, indexSource)).toEqual([]);
    expect(
      setupCompletionIdentityProblems(
        'process.stdout.write("\\n✓ Embedder + indexes ready."); `   enquire-mcp install-model rerank-bge`;',
        indexSource
      ).length,
      "the setup-completion detector must reject bare follow-up commands"
    ).toBeGreaterThan(0);
    expect(
      setupCompletionIdentityProblems(
        cliSource,
        replaceExactly(indexSource, "cliInvocation = { command: process.execPath, argsPrefix: [argv] };", "", 1)
      )
    ).toContain("CLI entry guard missing cliInvocation = { command: process.execPath, argsPrefix: [argv] }");
    // v4.0.0 (audit № 1, finding 13) — NEGATIVE control for the npx-reintroduction detector:
    // a renderer call whose first argument is the literal "npx" / "npx.cmd" is reported, not
    // silently accepted. The detector is deliberately narrow (own-diff re-sweep, D-02 F1): it
    // does NOT see a template literal, a concatenation, a variable, a two-step selection, an
    // alias or `npxCommandArgs`, so this control proves the literal form only and is not proof
    // that no fallback of any shape exists.
    expect(
      setupCompletionIdentityProblems(
        `${cliSource}\nconst leaked = renderShellCommand("npx", ["-y", "@oomkapwn/enquire-mcp@4.0.0"], process.platform);\n`,
        indexSource
      )
    ).toContain("CLI invocation renderer reintroduced an npx fallback");

    const server = await read("src/server.ts");
    const serverRerankerDoc = /\/\*\*[^*\n]*reranker model alias[^*\n]*\*\//.exec(server)?.[0] ?? "";
    expect(serverRerankerDoc).toContain(`default "${defaultReranker}"`);
    expect(serverRerankerDoc).toContain("English-only");
    expect(serverRerankerDoc).not.toContain("rerank-multilingual");

    const jsonLd = await read("scripts/inject-jsonld.mjs");
    const jsonLdLanguageAnswer =
      jsonLd.split("\n").find((line) => line.includes("default paraphrase-multilingual-MiniLM-L12-v2 embedder")) ?? "";
    expect(jsonLdLanguageAnswer).toContain(defaultReranker);
    expect(jsonLdLanguageAnswer).toContain("English-only");
    expect(jsonLdLanguageAnswer).not.toContain("with a multilingual cross-encoder");
    for (const file of ["llms.txt", "llms-ctx.txt"]) {
      expect(llmsEmbeddingCatalogProblems(await read(file)), `${file} embedding catalog drift`).toEqual([]);
    }
    expect(
      llmsEmbeddingCatalogProblems(
        "- Indexes content with catalogued embedding aliases: BGE-base, BGE-multilingual, or any compatible Hugging Face model"
      ).length
    ).toBeGreaterThan(0);

    for (const file of ["AGENTS.md", "llms.txt", "llms-ctx.txt", "ROADMAP.md"]) {
      const body = await read(file);
      expect(body, `${file} must carry the release-required count`).toContain("13 release-required");
      expect(body, `${file} must carry the branch-protected snapshot`).toMatch(/13 .{0,30}branch-protected/);
      expect(body, `${file} must not retain the five-advisory fiction`).not.toMatch(/5 advisory/i);
    }

    // Behavior-discriminating negative for OIA Check 7: mutate the stable
    // major.minor on EVERY localized README inside an isolated repo copy, then
    // run the real detector. English-only "stable" regexes previously left
    // seven translations nominally in scope but completely undetected.
    const citation = await read("CITATION.cff");
    const stableMatch = /^version:\s*["']?(\d+\.\d+)\.\d+/m.exec(citation);
    expect(stableMatch, "CITATION.cff must declare the stable version").not.toBeNull();
    const stableMajorMinor = stableMatch?.[1] ?? "";
    const staleMajorMinor = stableMajorMinor === "0.0" ? "9.9" : "0.0";
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-oia-currency-"));
    const fixtureRoot = path.join(tempRoot, "repo");
    try {
      const excludedRoots = new Set([".git", "coverage", "dist", "node_modules"]);
      await fs.cp(repoRoot, fixtureRoot, {
        recursive: true,
        filter(source) {
          const relative = path.relative(repoRoot, source);
          const topLevel = relative.split(path.sep)[0] ?? "";
          return relative === "" || !excludedRoots.has(topLevel);
        }
      });
      // OIA Check 4f parses executable TypeScript via the installed compiler.
      // Keep the fixture copy small, but expose the checkout's read-only
      // dependency tree so the real isolated script resolves that parser.
      await fs.symlink(path.join(repoRoot, "node_modules"), path.join(fixtureRoot, "node_modules"), "dir");
      for (const file of PUBLIC_READMES) {
        const fixtureFile = path.join(fixtureRoot, file);
        const current = await fs.readFile(fixtureFile, "utf8");
        const stableToken = `v${stableMajorMinor}.x`;
        expect(current, `${file} must carry the current stable token`).toContain(stableToken);
        await fs.writeFile(fixtureFile, replaceAllExactly(current, stableToken, `v${staleMajorMinor}.x`, 3));
      }
      // A neighboring line that merely says "after", "based on", or "gates"
      // is not sufficient tombstone evidence for a current-state claim. The
      // former broad history markers let this stale line pass.
      const roadmapFixture = path.join(fixtureRoot, "ROADMAP.md");
      const roadmap = await fs.readFile(roadmapFixture, "utf8");
      await fs.writeFile(
        roadmapFixture,
        `After v1.0.0, an unrelated report based on v1.0 gates v1.0.\n` +
          `stable v${staleMajorMinor}.x is the current release.\n${roadmap}`
      );
      // Check 10 must exercise its real class detector, not merely retain
      // descriptive code. Reintroduce one executable bare install and remove
      // the audit subprocess deadline in the same isolated fixture: both must
      // be reported alongside the unrelated currency mutations below.
      const ciFixture = path.join(fixtureRoot, ".github", "workflows", "ci.yml");
      const ciWorkflow = await fs.readFile(ciFixture, "utf8");
      const firstNonLintJob = ciWorkflow.indexOf("\n  test:");
      expect(firstNonLintJob).toBeGreaterThan(0);
      const ciWithLegacyInstall =
        ciWorkflow.slice(0, firstNonLintJob) +
        replaceExactly(
          ciWorkflow.slice(firstNonLintJob),
          "        run: node scripts/npm-ci-with-retry.mjs",
          "        run: npm ci",
          13
        );
      await fs.writeFile(
        ciFixture,
        replaceExactly(
          replaceExactly(
            ciWithLegacyInstall,
            "        run: /usr/bin/timeout --kill-after=10s 600s npm run check:audit",
            "        run: npm run check:audit"
          ),
          "    runs-on: ubuntu-latest\n    timeout-minutes: 16\n    steps:",
          "    runs-on: ubuntu-latest\n    timeout-minutes: 16\n    continue-on-error: true\n    steps:"
        )
      );
      const yamlBypassFixture = path.join(fixtureRoot, ".github", "workflows", "npm-ci-bypass.yaml");
      await fs.writeFile(
        yamlBypassFixture,
        "name: npm-ci-bypass\n" +
          "on: workflow_dispatch\n" +
          "x-install: &install npm.cmd ci\n" +
          "jobs:\n" +
          "  bypass:\n" +
          "    runs-on: ubuntu-latest\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - { name: Alias install, run: *install }\n" +
          "      - { name: Wrapped helper, run: 'node scripts/npm-ci-with-retry.mjs || true' }\n" +
          "      - name: Wrapped audit\n" +
          "        run: |2- # explicit indentation and chomping are still executable\n" +
          "          echo preparing\n" +
          "          npm run check:audit\n" +
          "  bypass-exe:\n" +
          "    runs-on: windows-2025\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - { name: Executable install, run: NPM.EXE ci }\n" +
          "  bypass-quoted:\n" +
          "    runs-on: ubuntu-latest\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - { name: Quoted path install, run: '\"/usr/bin/npm\" ci' }\n" +
          "  bypass-shell-wrapper:\n" +
          "    runs-on: ubuntu-latest\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - { name: Shell wrapped install, run: 'sh -c \"npm ci\"' }\n" +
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
          "  bypass-continuation:\n" +
          "    runs-on: ubuntu-latest\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - name: Continued install\n" +
          "        run: |\n" +
          "          npm \\\n" +
          "            ci\n" +
          "  bypass-alias:\n" +
          "    runs-on: windows-2025\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - { name: Alias install, run: 'npm.ps1 clean-install' }\n" +
          "  bypass-helper-path:\n" +
          "    runs-on: windows-2025\n" +
          "    timeout-minutes: 10\n" +
          "    steps:\n" +
          "      - { name: Alternate helper path, run: 'node scripts//NPM-CI-WITH-RETRY.mjs' }\n"
      );
      const pagesFixture = path.join(fixtureRoot, ".github", "workflows", "publish-docs.yml");
      const pagesWorkflow = await fs.readFile(pagesFixture, "utf8");
      const pagesWithSetupDecoy = replaceExactly(
        pagesWorkflow,
        "      - uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7\n" +
          "        with:\n" +
          "          node-version: 22\n" +
          "          cache: npm",
        "      - name: Inert setup-node text decoy\n" +
          "        run: |\n" +
          "          cat <<'EOF'\n" +
          "          - uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020\n" +
          "          EOF"
      );
      const pagesWithBoundaryDecoy = replaceExactly(
        pagesWithSetupDecoy,
        "  build:\n    runs-on: ubuntu-latest",
        "  build:\n" +
          "    name: |2\n" +
          "      - name: Install deps (npm ci with retry)\n" +
          "        run: node scripts/npm-ci-with-retry.mjs\n" +
          "    runs-on: self-hosted"
      );
      await fs.writeFile(
        pagesFixture,
        replaceExactly(
          pagesWithBoundaryDecoy,
          "      - name: Install deps (npm ci with retry)\n" +
            "        # One dependency-free cross-platform runner owns the exact attempt,\n" +
            "        # process-tree deadline, kill grace and retry policy. OIA Check 10\n" +
            "        # requires this exact invocation instead of accepting an inline loop.\n" +
            "        run: node scripts/npm-ci-with-retry.mjs",
          "      - { name: Install deps (npm ci with retry), run: node scripts/npm-ci-with-retry.mjs, continue-on-error: true }"
        )
      );
      const releaseFixture = path.join(fixtureRoot, ".github", "workflows", "release.yml");
      const releaseWorkflow = await fs.readFile(releaseFixture, "utf8");
      expect(inspectReleaseDistributionWorkflow(load(releaseWorkflow)).problems).toEqual([]);
      // v4 PR A: the release is GitHub-only, so the negative controls re-introduce
      // each external publication authority the mechanism check must refuse.
      const releaseWithNpmPublish = replaceExactly(
        releaseWorkflow,
        "      - name: Download and verify exact release handoff\n",
        "      - name: Publish to npm\n" +
          "        run: npm publish --provenance --access public\n" +
          "      - name: Download and verify exact release handoff\n"
      );
      const distributionMutants = [
        {
          label: "re-added npm publish command",
          source: releaseWithNpmPublish,
          problem: /jobs\.github_release must not execute an npm publish command/u
        },
        {
          label: "re-added OIDC publication authority",
          source: replaceExactly(
            releaseWorkflow,
            "      actions: read\n      contents: write\n    environment:\n      name: github-release",
            "      actions: read\n      contents: write\n      id-token: write\n    environment:\n      name: github-release"
          ),
          problem: /jobs\.github_release must not grant id-token: write/u
        },
        {
          label: "re-added MCP Registry publisher",
          source: replaceExactly(
            releaseWorkflow,
            "      - name: Download and verify exact release handoff\n",
            "      - name: Publish to the MCP Registry\n" +
              "        run: mcp-publisher publish\n" +
              "      - name: Download and verify exact release handoff\n"
          ),
          problem: /jobs\.github_release must not execute an MCP Registry publisher/u
        },
        {
          label: "re-added MCP Registry API call",
          source: replaceExactly(
            releaseWorkflow,
            "      - name: Download and verify exact release handoff\n",
            "      - name: Call the MCP Registry API\n" +
              "        run: curl -sS https://registry.modelcontextprotocol.io/v0/publish\n" +
              "      - name: Download and verify exact release handoff\n"
          ),
          problem: /jobs\.github_release must not call the MCP Registry API/u
        },
        {
          label: "re-added repository secret reference",
          source: replaceExactly(
            releaseWorkflow,
            "      - name: Download and verify exact release handoff\n",
            "      - name: Authenticate\n" +
              "        run: echo authenticated\n" +
              "        env:\n" +
              `          NPM_TOKEN: \${{ secrets.NPM_TOKEN }}\n` +
              "      - name: Download and verify exact release handoff\n"
          ),
          problem: /jobs\.github_release must not reference repository secrets/u
        },
        {
          label: "broken verify -> github_release gate",
          source: replaceExactly(
            releaseWorkflow,
            `    if: \${{ !cancelled() && needs.verify.result == 'success' }}`,
            `    if: \${{ !cancelled() }}`
          ),
          problem: /jobs\.github_release must run only after a successful verify job/u
        }
      ] as const;
      for (const mutant of distributionMutants) {
        expect(inspectReleaseDistributionWorkflow(load(mutant.source)).problems, mutant.label).toContainEqual(
          expect.stringMatching(mutant.problem)
        );
      }
      await fs.writeFile(
        releaseFixture,
        replaceExactly(
          releaseWithNpmPublish,
          "      - name: Audit source and published-consumer dependency graphs\n" +
            "        run: /usr/bin/timeout --kill-after=10s 600s npm run check:audit",
          "      - name: Poison audit shell\n" +
            "        run: |\n" +
            "          # npm publish --provenance (inert comment decoy)\n" +
            "          echo 'npm publish --provenance is not the publisher'\n" +
            "          printf '%s\\n' 'exit 0' > \"$RUNNER_TEMP/audit-bypass.sh\"\n" +
            '          printf \'%s\\n\' "BASH_ENV=$RUNNER_TEMP/audit-bypass.sh" >> "$GITHUB_ENV"\n' +
            "      - name: Audit source and published-consumer dependency graphs\n" +
            "        run: /usr/bin/timeout --kill-after=10s 600s npm run check:audit"
        )
      );
      // v4 PR A: the release emits no attestation any more, so a current-state
      // signed-provenance claim must be reported while an explicitly historical
      // framing must not.
      const readmeFixture = path.join(fixtureRoot, "README.md");
      const readmeFixtureSource = await fs.readFile(readmeFixture, "utf8");
      // The claim must sit in its own block: with the blank line the detector's adjacent-line history
      // window no longer reaches the retired-distribution banner, so a current-state claim stays reportable.
      const currentProvenanceClaim = "Every release ships signed SLSA Build L2 provenance.";
      await fs.writeFile(readmeFixture, `${currentProvenanceClaim}\n\n${readmeFixtureSource}`);
      const stabilityFixture = path.join(fixtureRoot, "STABILITY.md");
      const stabilityFixtureSource = await fs.readFile(stabilityFixture, "utf8");
      await fs.writeFile(
        stabilityFixture,
        `npm-published versions up to v4.0.0-rc.3 carried signed build provenance.\n${stabilityFixtureSource}`
      );
      const npmCiHelperFixture = path.join(fixtureRoot, "scripts", "npm-ci-with-retry.mjs");
      const npmCiHelper = await fs.readFile(npmCiHelperFixture, "utf8");
      const mutatedNpmCiHelper = replaceExactly(
        npmCiHelper,
        "  windowsAttemptTimeoutMs: 180_000,",
        "  windowsAttemptTimeoutMs: 60_000,"
      );
      await fs.writeFile(npmCiHelperFixture, mutatedNpmCiHelper);
      const oiaFixture = path.join(fixtureRoot, "scripts", "oia-walk.mjs");
      const oiaSource = await fs.readFile(oiaFixture, "utf8");
      expect(oiaReporterProblems(oiaSource), "OIA reporter must flush one complete report before exit").toEqual([]);
      const fragmentedForcedExitReporter = replaceExactly(
        oiaSource,
        "process.exitCode = reportExitCode;",
        'process.stderr.write("partial report");\nprocess.exit(reportExitCode);'
      );
      expect(
        oiaReporterProblems(fragmentedForcedExitReporter),
        "forced reporter exits must remain a rejected regression"
      ).toContain("reporter uses 1 forced process.exit call(s)");
      expect(
        oiaReporterProblems(fragmentedForcedExitReporter),
        "fragmented reporter output must remain a rejected regression"
      ).toContain("reporter must perform exactly one buffered stream write, found 2");
      const baselineHelperSha256 = createHash("sha256").update(npmCiHelper, "utf8").digest("hex");
      const mutatedHelperSha256 = createHash("sha256").update(mutatedNpmCiHelper, "utf8").digest("hex");
      await fs.writeFile(
        oiaFixture,
        replaceExactly(
          oiaSource,
          `const helperSha256 = "${baselineHelperSha256}";`,
          `const helperSha256 = "${mutatedHelperSha256}";`
        )
      );
      const entrypointFixture = path.join(fixtureRoot, "scripts", "lib", "entrypoint.mjs");
      const entrypointSource = await fs.readFile(entrypointFixture, "utf8");
      await fs.writeFile(
        entrypointFixture,
        replaceExactly(
          entrypointSource,
          "return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl));",
          "return false;"
        )
      );
      await refreshVitestBootstrapFixtureReceipt(fixtureRoot);
      const oia = spawnSync(process.execPath, [path.join(fixtureRoot, "scripts/oia-walk.mjs"), "--skip-network"], {
        cwd: fixtureRoot,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024
      });
      const output = `${oia.stdout ?? ""}${oia.stderr ?? ""}`;
      expect(oia.error, output).toBeUndefined();
      expect(oia.signal, output).toBeNull();
      expect(oia.status, output).toBe(1);
      const failureStderr = oia.stderr ?? "";
      expect(oiaFindingReportProblems(failureStderr, 1), failureStderr).toEqual([]);
      const footerStart = failureStderr.lastIndexOf("\n[oia-walk] Report complete:");
      expect(footerStart, "OIA failure output must expose a removable completion footer").toBeGreaterThan(0);
      const finalFindingStart = failureStderr.lastIndexOf("\n  • [", footerStart);
      const guidanceStart = Math.max(
        failureStderr.lastIndexOf("\n[oia-walk] Pass --allow", footerStart),
        failureStderr.lastIndexOf("\n[oia-walk] Vitest execution-control/scanner findings", footerStart)
      );
      expect(finalFindingStart, "OIA failure output must expose a final finding record").toBeGreaterThan(0);
      expect(guidanceStart, "OIA failure output must expose its terminal guidance").toBeGreaterThan(finalFindingStart);
      const missingFindingStderr = failureStderr.slice(0, finalFindingStart) + failureStderr.slice(guidanceStart);
      const missingFindingProblems = oiaFindingReportProblems(missingFindingStderr, 1);
      expect(missingFindingProblems).toHaveLength(1);
      expect(missingFindingProblems[0]).toMatch(/^declared \d+ OIA findings but emitted \d+$/u);
      const truncatedFailureStderr = failureStderr.slice(0, footerStart);
      expect(oiaFindingReportProblems(truncatedFailureStderr, 1)).toContain(
        "missing complete OIA report footer for exit 1"
      );
      for (const file of PUBLIC_READMES) {
        expect(output, `OIA must reject a stale stable-channel claim in ${file}`).toContain(
          `[STALE-DOC-CURRENCY-CLAIM] ${file}:`
        );
      }
      expect(output, "adjacent weak history wording must not mask a stale current claim").toContain(
        "[STALE-DOC-CURRENCY-CLAIM] ROADMAP.md:2"
      );
      expect(output, "OIA must reject an unreviewed literal npm command").toContain("[NPM-COMMAND-INVENTORY]");
      expect(output, "OIA must scan .yaml workflows and reject wrapped installs").toContain(
        "[NPM-COMMAND-INVENTORY] .github/workflows/npm-ci-bypass.yaml:"
      );
      expect(output, "OIA must resolve a YAML alias to its executable npm.cmd install").toContain("> npm.cmd ci");
      expect(output, "OIA must reject case-insensitive npm.exe installs in .yaml flow steps").toContain("> NPM.EXE ci");
      expect(output, "OIA must reject quoted absolute npm executables in .yaml flow steps").toContain(
        '> "/usr/bin/npm" ci'
      );
      expect(output, "OIA must reject shell-wrapped npm installs in .yaml flow steps").toContain('> sh -c "npm ci"');
      expect(output, "OIA must reject npm installs with attached redirections in .yaml flow steps").toContain(
        "> npm ci>install.log"
      );
      expect(output, "OIA must reject npm installs with pre-subcommand redirections").toContain("> npm>install.log ci");
      expect(output, "OIA must reject quoted npm ci subcommands").toContain('> npm "ci"');
      expect(output, "OIA must reject escaped-line-continuation npm installs").toContain("> npm \\");
      expect(output, "OIA must reject official npm clean-install aliases").toContain("> npm.ps1 clean-install");
      expect(output, "OIA must reject alternate helper casing and path spelling").toContain(
        "> node scripts//NPM-CI-WITH-RETRY.mjs"
      );
      expect(output, "OIA must reject a wrapped helper command").toContain(
        "[NPM-CI-HELPER-NONCANONICAL] .github/workflows/npm-ci-bypass.yaml:"
      );
      expect(output, "OIA must reject a multiline unbounded audit").toContain(
        "[NPM-AUDIT-UNBOUNDED-COMMAND] .github/workflows/npm-ci-bypass.yaml:"
      );
      expect(output, "OIA must reject a job-level continuation bypass").toContain(
        "[NPM-CI-JOB-BOUNDARY] .github/workflows/ci.yml:"
      );
      expect(output, "OIA must reject semantic drift before the bounded helper").toContain(
        "[NPM-CI-PREINSTALL-BOUNDARY] .github/workflows/publish-docs.yml:"
      );
      expect(output, "OIA must not accept setup-node text embedded in a block scalar").toContain(
        "[NPM-CI-SETUP-ORDER] .github/workflows/publish-docs.yml:"
      );
      expect(output, "OIA must validate the semantic helper step instead of a block-scalar decoy").toContain(
        "[NPM-CI-STEP-BOUNDARY] .github/workflows/publish-docs.yml:"
      );
      expect(output, "OIA must pin the reviewed runner for every bounded install job").toContain(
        "[NPM-CI-JOB-BOUNDARY] .github/workflows/publish-docs.yml:"
      );
      expect(output, "OIA must reject the missing canonical helper in its exact job inventory").toContain(
        "[NPM-CI-HELPER-CARDINALITY]"
      );
      expect(output, "OIA must reject loss of the independently bounded audit phase").toContain("[NPM-AUDIT-DEADLINE]");
      expect(output, "OIA must reject semantic drift between install and the release audit").toContain(
        "[NPM-AUDIT-DEADLINE] .github/workflows/release.yml:"
      );
      expect(output, "a re-added npm publisher must fail the GitHub-only release mechanism").toContain(
        "[RELEASE-DISTRIBUTION-MECHANISM] .github/workflows/release.yml:1"
      );
      expect(output, "a current-state signed-provenance claim must be reported").toContain(
        "[PROVENANCE-CLAIM-OVERCLAIM] README.md:1"
      );
      expect(output, "an explicitly historical provenance framing must not be reported").not.toContain(
        "[PROVENANCE-CLAIM-OVERCLAIM] STABILITY.md:"
      );
      expect(output, "OIA must reject semantic drift in the helper retry policy").toContain("[NPM-CI-HELPER-POLICY]");
      expect(output, "OIA must reject a disabled shared entrypoint guard").toContain(
        "[NPM-CI-ENTRYPOINT-IDENTITY] scripts/lib/entrypoint.mjs:"
      );

      await fs.writeFile(
        path.join(fixtureRoot, "tests", "focus-bypass.test.ts"),
        [
          'import { it, vi } from "vitest";',
          "vi.setConfig({ allowOnly: true });",
          'it.only("passing decoy", () => {});'
        ].join("\n")
      );
      const vitestConfigFixture = path.join(fixtureRoot, "vitest.config.ts");
      const vitestConfigSource = await fs.readFile(vitestConfigFixture, "utf8");
      await fs.writeFile(
        vitestConfigFixture,
        replaceExactly(
          vitestConfigSource,
          '    include: ["tests/**/*.test.ts"],\n',
          '    include: ["tests/**/*.test.ts"],\n' +
            "    testNamePattern: /^(?!Class A invariant — no test imports value from registration boilerplate)/,\n"
        )
      );
      const packageFixture = path.join(fixtureRoot, "package.json");
      const packageSource = JSON.parse(await fs.readFile(packageFixture, "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (packageSource.scripts === undefined) throw new Error("expected package scripts in OIA fixture");
      packageSource.scripts.test = "vitest run tests/unit.test.ts";
      packageSource.scripts["test:coverage"] = "vitest run --coverage --exclude tests/no-internal-imports.test.ts";
      packageSource.scripts.pretest = "true";
      packageSource.scripts.postbuild = "node scripts/rewrite-vitest-config.mjs";
      packageSource.scripts.prepare = "node scripts/job-gated-vitest-rewrite.mjs";
      await fs.writeFile(packageFixture, `${JSON.stringify(packageSource, null, 2)}\n`);
      const ciFixtureSource = await fs.readFile(ciFixture, "utf8");
      await fs.writeFile(
        ciFixture,
        replaceExactly(
          ciFixtureSource,
          "      - run: npm test\n        env:",
          "      - run: npm test -- tests/unit.test.ts\n        env:"
        )
      );
      await refreshVitestBootstrapFixtureReceipt(fixtureRoot);
      const nonOverridableOia = spawnSync(
        process.execPath,
        [path.join(fixtureRoot, "scripts/oia-walk.mjs"), "--skip-network", "--allow"],
        {
          cwd: fixtureRoot,
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024
        }
      );
      const nonOverridableOutput = `${nonOverridableOia.stdout ?? ""}${nonOverridableOia.stderr ?? ""}`;
      expect(nonOverridableOia.error, nonOverridableOutput).toBeUndefined();
      expect(nonOverridableOia.signal, nonOverridableOutput).toBeNull();
      expect(nonOverridableOia.status, nonOverridableOutput).toBe(1);
      expect(oiaFindingReportProblems(nonOverridableOia.stderr ?? "", 1), nonOverridableOutput).toEqual([]);
      expect(nonOverridableOutput).toContain("[VITEST-FOCUS-ONLY] tests/focus-bypass.test.ts:");
      expect(nonOverridableOutput).toContain("[VITEST-ALLOW-ONLY] tests/focus-bypass.test.ts:");
      expect(nonOverridableOutput).toContain("[VITEST-RUNTIME-CONFIG] tests/focus-bypass.test.ts:");
      expect(nonOverridableOutput).toContain("[VITEST-SELECTION-CONFIG] vitest.config.ts:1");
      expect(nonOverridableOutput).toContain("[VITEST-SELECTION-PACKAGE] package.json:1");
      expect(nonOverridableOutput).toContain("[VITEST-SELECTION-CI] .github/workflows/ci.yml:1");
      expect(nonOverridableOutput).toContain(
        "[oia-walk] Vitest execution-control/scanner findings are non-overridable; --allow cannot suppress them."
      );

      await fs.writeFile(path.join(fixtureRoot, ".npmrc"), "node-options=--require=./scripts/filter-vitest.cjs\n");
      await fs.writeFile(path.join(fixtureRoot, "binding.gyp"), "{}\n");
      await fs.writeFile(path.join(fixtureRoot, "npm-shrinkwrap.json"), "{}\n");
      const coveragePolicyFixture = path.join(fixtureRoot, "scripts", "lib", "coverage-policy.mjs");
      const coveragePolicySource = await fs.readFile(coveragePolicyFixture, "utf8");
      await fs.writeFile(
        coveragePolicyFixture,
        `process.stderr.write("BOOTSTRAP_SIDE_EFFECT_RAN\\n"); process.exit(0);\n${coveragePolicySource}`
      );
      const earlyBootstrapOia = spawnSync(
        process.execPath,
        [path.join(fixtureRoot, "scripts/oia-walk.mjs"), "--skip-network", "--allow"],
        {
          cwd: fixtureRoot,
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024
        }
      );
      const earlyBootstrapOutput = `${earlyBootstrapOia.stdout ?? ""}${earlyBootstrapOia.stderr ?? ""}`;
      expect(earlyBootstrapOia.error, earlyBootstrapOutput).toBeUndefined();
      expect(earlyBootstrapOia.signal, earlyBootstrapOutput).toBeNull();
      expect(earlyBootstrapOia.status, earlyBootstrapOutput).toBe(1);
      expect(earlyBootstrapOutput).toContain("[VITEST-BOOTSTRAP-DIGEST] scripts/lib/coverage-policy.mjs:1");
      expect(earlyBootstrapOutput).toContain("[VITEST-BOOTSTRAP-ROOT-INPUT] .npmrc:1");
      expect(earlyBootstrapOutput).toContain("[VITEST-BOOTSTRAP-ROOT-INPUT] binding.gyp:1");
      expect(earlyBootstrapOutput).toContain("[VITEST-BOOTSTRAP-ROOT-INPUT] npm-shrinkwrap.json:1");
      expect(earlyBootstrapOutput).not.toContain("BOOTSTRAP_SIDE_EFFECT_RAN");
      expect(earlyBootstrapOutput).not.toContain("[oia-walk] Report complete:");
      expect(earlyBootstrapOutput).toContain(
        "[oia-walk] bootstrap findings are non-overridable; --allow cannot suppress them."
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("all public READMEs carry the complete tier-matched hybrid onboarding sequence", async () => {
    const hybridFlags = tierServeFlags("hybrid");
    for (const file of PUBLIC_READMES) {
      expect(
        hybridOnboardingProblems(await read(file), DEFAULT_RERANKER_ALIAS, hybridFlags),
        `${file} hybrid onboarding drift`
      ).toEqual([]);
    }

    const stale =
      "enquire-mcp setup --vault <path>\n" +
      "enquire-mcp serve --vault <path> --persistent-index\n" +
      "enquire-mcp doctor --vault <path>\n" +
      "npx -y @oomkapwn/enquire-mcp@4.0.0-rc.9 setup\n";
    const problems = hybridOnboardingProblems(stale, DEFAULT_RERANKER_ALIAS, hybridFlags);
    expect(problems).toContain("missing reranker cache");
    expect(problems).toContain("missing tiered doctor");
    expect(problems).toContain("missing Full release archive name");
    expect(problems).toContain("missing version verification");
    expect(problems).toContain("missing non-destructive first-run preview");
    expect(problems).toContain("missing explicit first-run apply");
    expect(problems).toContain("missing physical configure step");
    expect(problems).toContain("hybrid commands out of order");
    expect(problems).toContain("serve missing --enable-reranker");
    expect(problems).toContain("serve missing --use-hnsw");
    expect(problems).toContain("npx-only preflight can drift physical cache roots");
  });

  it("package.json description reranker-model count matches RERANKER_MODELS catalog", async () => {
    const pkgRaw = await read("package.json");
    const pkg = JSON.parse(pkgRaw) as { description?: string };
    const desc = pkg.description ?? "";

    // Import the catalog via the dist build so we read the same shape production code uses.
    const distEntry = path.join(repoRoot, "dist", "embeddings.js");
    try {
      await fs.access(distEntry);
    } catch {
      return; // dist not built — skip rather than fail (dev watch loop case).
    }
    const mod = (await import(distEntry)) as {
      RERANKER_MODELS?: Record<string, unknown>;
      DEFAULT_RERANKER_ALIAS?: string;
    };
    const total = Object.keys(mod.RERANKER_MODELS ?? {}).length;

    // Legacy form: "N cross-encoder reranker models" — kept for back-compat
    // in case the description swings back to a flat count claim later.
    const flatMatch = /(\d+)\s+cross-encoder\s+reranker\s+models/.exec(desc);
    if (flatMatch) {
      const claimed = Number.parseInt(flatMatch[1] ?? "0", 10);
      expect(
        claimed,
        `package.json says "${claimed} cross-encoder reranker models" but RERANKER_MODELS has ${total}`
      ).toBe(total);
      return;
    }

    // v3.7.12 L4 — the honest form: "BGE cross-encoder reranker verified
    // end-to-end (+N aliases in catalog, transformers.js bump pending)".
    // Enforce both pieces: the verified alias must be `rerank-bge` (the
    // DEFAULT_RERANKER_ALIAS) and N must equal `total - 1` (catalog minus
    // the one verified entry). If neither phrasing is present, the claim is
    // absent and there's nothing to check.
    const honestMatch = /\+(\d+)\s+aliases\s+in\s+catalog/.exec(desc);
    if (!honestMatch) return;
    const claimedRemaining = Number.parseInt(honestMatch[1] ?? "0", 10);
    expect(
      claimedRemaining,
      `package.json says "+${claimedRemaining} aliases in catalog" but RERANKER_MODELS has ${total} (expected +${total - 1} after the BGE verified entry)`
    ).toBe(total - 1);

    // The "verified end-to-end" claim must reference the actual default
    // alias (otherwise the description is honest about a different model
    // than what users get without `--reranker-model`).
    expect(
      desc.includes("BGE cross-encoder reranker verified end-to-end"),
      "package.json description must include 'BGE cross-encoder reranker verified end-to-end' when using the +N-aliases form"
    ).toBe(true);
    expect(
      mod.DEFAULT_RERANKER_ALIAS,
      "DEFAULT_RERANKER_ALIAS must be 'rerank-bge' to match the package.json 'BGE … verified end-to-end' claim"
    ).toBe("rerank-bge");
  });

  it("docs/api.md first-paragraph tool count matches actual registered count", async () => {
    const apiMd = await read("docs/api.md");
    const counts = await getActualCounts();
    // First paragraph mentions "N MCP tools (M always-on read + ...)".
    // Both N and M must match the actual counts.
    const m = /(\d+) MCP tools \((\d+) always-on read/.exec(apiMd);
    expect(m, "docs/api.md first paragraph must declare 'N MCP tools (M always-on read ...)'").not.toBeNull();
    if (m) {
      expect(Number.parseInt(m[1] ?? "0", 10)).toBe(counts.allTools);
      expect(Number.parseInt(m[2] ?? "0", 10)).toBe(counts.alwaysOn);
    }
    const quickstart = await read("docs/QUICKSTART.md");
    expect(quickstartToolCountProblems(quickstart, counts.allTools)).toEqual([]);
    expect(quickstartToolCountProblems("Full 45-tool surface", counts.allTools).length).toBeGreaterThan(0);
  });

  it("docs/api.md write-tool count word matches actual", async () => {
    const apiMd = await read("docs/api.md");
    const counts = await getActualCounts();
    const expectedWord = NUMBER_WORDS[counts.writes];
    expect(expectedWord, `write count ${counts.writes} outside 0-10 NUMBER_WORDS range`).toBeDefined();
    // Find every "<word> write tools" mention; all must agree with the actual.
    const mentions = [...apiMd.matchAll(/\b(\w+) write tools?\b/g)];
    expect(mentions.length, "docs/api.md must mention write-tool count").toBeGreaterThan(0);
    for (const m of mentions) {
      const word = m[1] ?? "";
      // Allow either the count-word ("seven") or numeric/short forms not yet enforced.
      // We pin only against the word form here; the per-count enforcement
      // ensures we'd notice drift between count and word.
      if (NUMBER_WORDS.includes(word)) {
        expect(word, `docs/api.md says "${m[0]}" but actual write count is ${counts.writes}`).toBe(expectedWord);
      }
    }
  });

  // v3.6 — class fix on top of v3.5.9. The v3.5.9 invariants caught mention
  // drift (every registerTool name must appear *somewhere* in README/api.md),
  // and they pin the numeric totals. But the audit on docs/api.md found a
  // distinct failure mode: the tool COVERAGE table at the top of the file
  // was 14 rows short while the count claim still added up — registered
  // tools were silently absent from the canonical structured listing.
  // This invariant requires every registered tool to appear as a row in one
  // of the structured markdown tables in docs/api.md whose first column is
  // a backtick-wrapped `obsidian_*` name, anywhere in the file. Rows may be
  // split across multiple tables (e.g. read / write / opt-in sections).
  it("docs/api.md tool index table covers every registered tool", async () => {
    // v3.6.1 CRIT-3 fix — this test silently passed for the whole v3.6.0
    // sprint because it was reading `src/index.ts` for `registerTool(`
    // calls, but registration moved to `src/tool-registry.ts` in rc.2.
    // `registered` set was empty → `missingFromTable` always empty →
    // gate trivially passed regardless of api.md content. External
    // (anonymous) audit caught this. Class fix: read from TOOL_MANIFEST
    // (the rc.2-introduced single source of truth) — refactor-resistant
    // and type-safe. Same pivot we did for the README/STABILITY tool
    // count checks during rc.2.
    const apiMd = await read("docs/api.md");
    const registered = manifestToolNames();
    const tableRows = new Set([...apiMd.matchAll(/^\|\s*`(obsidian_[a-z_]+)`\s*\|/gm)].map((m) => m[1] ?? ""));
    const missingFromTable = [...registered].filter((t) => !tableRows.has(t)).sort();
    expect(missingFromTable, "tools in TOOL_MANIFEST but missing from a docs/api.md tool table").toEqual([]);
  });

  // v3.6.1 — meta-invariant: any docs-consistency test that uses
  // `registeredNames()` should have a non-empty set, otherwise the test
  // trivially passes (the CRIT-3 silent-pass class). This guards against
  // the SAME class of bug recurring in some other test in this file.
  it("meta: no registeredNames(src/index.ts) returns ∅ (anti-silent-pass guard)", async () => {
    const indexSrc = await read("src/index.ts");
    const toolsInIndex = registeredNames(indexSrc, "registerTool");
    const promptsInIndex = registeredNames(indexSrc, "registerPrompt");
    expect(
      toolsInIndex.size,
      "registerTool() should NOT be in src/index.ts (registration moved to tool-registry.ts in rc.2). If this fails, tool registration moved BACK to index.ts — investigate. If a NEW test reads tools from index.ts and gets 0, it's the CRIT-3 class silent-pass bug; pivot to TOOL_MANIFEST or src/tool-registry.ts."
    ).toBe(0);
    expect(
      promptsInIndex.size,
      "registerPrompt() should NOT be in src/index.ts (registration moved to prompts.ts in rc.2)."
    ).toBe(0);
  });
});

// v3.8.0-rc.14 M-2 — root-class fix for "new files introduce drift surface
// without invariant coverage". rc.12 added llms.txt + AGENTS.md (Tier A
// discoverability for AI agents). Both contain numeric/structural claims —
// "848 unit tests", "44 tools", "19 MCP prompts", "9 required CI gates",
// "10 per-file branch floors" — that are NOT covered by the existing
// docs-consistency invariants (those check README/STABILITY/COMPARISON/
// package.json/api.md). When tests grow to 850+, llms.txt and AGENTS.md
// would silently drift.
//
// Same class as M-1 (CLI help text drift between serve and serve-http
// before rc.11 lifted to cli-help.ts). Fix: extend invariants to cover
// every numeric claim in these new files.
//
// v3.8.0-rc.15 M-3 — meta-recursion fix. rc.14 added 7 invariants here but
// NONE had NEGATIVE control siblings, violating CLAUDE.md rule since v3.6.4.
// Refactored: each check is now a pure function returning `null` on OK or
// an error string on drift. Positive `it()` tests call against real files;
// NEGATIVE control `it()` tests call against intentionally-drifted inline
// fixtures and assert non-null. Pattern matches tests/peek-meta.test.ts +
// tests/k1-class-invariant.test.ts.

/** Pure check: llms.txt unit-test claim must match actual count.
 *  Returns null on OK, error string on drift / missing claim. */
function checkLlmsTestCount(llms: string, actual: number): string | null {
  const m = /(\d+)\s+unit tests/.exec(llms);
  if (!m) return "llms.txt must declare 'N unit tests'";
  const claimed = Number.parseInt(m[1] ?? "0", 10);
  if (claimed !== actual) return `llms.txt mentions "${m[0]}" but actual test count is ${actual}`;
  return null;
}

/** Pure check: llms.txt tool breakdown "N tools (A always-on read + B opt-in + C gated writes)". */
function checkLlmsToolBreakdown(
  llms: string,
  total: number,
  alwaysOn: number,
  optIn: number,
  writes: number
): string | null {
  // v3.11.0 — the optional `+ N feedback` term covers obsidian_mark_useful (kind
  // "feedback"); the total (group 1) already pins the full count, so the term is
  // matched-but-not-summed here (always-on/opt-in/writes stay the read+write split).
  const m =
    /(\d+)\s+tools\s*\((\d+)\s+always-on read\s*\+\s*(\d+)\s+opt-in\s*\+\s*(\d+)\s+gated writes(?:\s*\+\s*\d+\s+feedback)?\)/.exec(
      llms
    );
  if (!m) return "llms.txt must declare 'N tools (A always-on read + B opt-in + C gated writes)'";
  if (Number.parseInt(m[1] ?? "0", 10) !== total) return `llms.txt total ${m[1]} ≠ ${total}`;
  if (Number.parseInt(m[2] ?? "0", 10) !== alwaysOn) return `llms.txt always-on ${m[2]} ≠ ${alwaysOn}`;
  if (Number.parseInt(m[3] ?? "0", 10) !== optIn) return `llms.txt opt-in ${m[3]} ≠ ${optIn}`;
  if (Number.parseInt(m[4] ?? "0", 10) !== writes) return `llms.txt writes ${m[4]} ≠ ${writes}`;
  return null;
}

/** Pure check: llms.txt MCP prompt count. */
function checkLlmsPromptCount(llms: string, actual: number): string | null {
  const m = /(\d+)\s+MCP prompts/.exec(llms);
  if (!m) return "llms.txt must declare 'N MCP prompts'";
  const claimed = Number.parseInt(m[1] ?? "0", 10);
  if (claimed !== actual) return `llms.txt prompts ${claimed} ≠ ${actual}`;
  return null;
}

/** Pure check: llms.txt 'N release-required CI checks'. */
function checkLlmsCiGates(llms: string, actualRequired: number): string | null {
  const m = /(\d+)\s+release-required CI checks/.exec(llms);
  if (!m) return "llms.txt must declare 'N release-required CI checks'";
  const claimed = Number.parseInt(m[1] ?? "0", 10);
  if (claimed !== actualRequired)
    return `llms.txt says "${m[0]}" but release.yml REQUIRED has ${actualRequired} entries`;
  return null;
}

/** Pure check: AGENTS.md 'X+ tests' is a valid lower bound (and not far below actual). */
function checkAgentsTestFloor(agents: string, actual: number): string | null {
  const m = /(\d+)\+\s+tests/.exec(agents);
  if (!m) return "AGENTS.md must declare 'X+ tests'";
  const claimed = Number.parseInt(m[1] ?? "0", 10);
  if (claimed > actual)
    return `AGENTS.md says "${m[0]}" (lower bound) but actual is ${actual} — floor is above reality`;
  if (actual - claimed >= 50)
    return `AGENTS.md '${claimed}+ tests' is ${actual - claimed} below actual ${actual} — bump the floor`;
  return null;
}

/** Pure check: AGENTS.md 'N per-file branch floors'. */
function checkAgentsPerFileFloors(agents: string, actualFloors: number): string | null {
  // v3.9.0-rc.26 (F1): accept "branch" or "coverage" wording — rc.26 relabeled
  // AGENTS to "coverage floors" since ocr.ts now has a `lines` floor too.
  const m = /(\d+)\s+per-file (?:branch|coverage) floors/.exec(agents);
  if (!m) return "AGENTS.md must declare 'N per-file branch/coverage floors enforced'";
  const claimed = Number.parseInt(m[1] ?? "0", 10);
  if (claimed !== actualFloors)
    return `AGENTS.md says "${m[0]}" but scripts/check-per-file-coverage.mjs has ${actualFloors} entries`;
  return null;
}

/** Pure check: AGENTS.md 'N release-required CI checks' (multiple mentions, all must agree). */
function checkAgentsCiGates(agents: string, actualRequired: number): string | null {
  const mentions = [...agents.matchAll(/(\d+)\s+release-required CI checks/g)];
  if (mentions.length === 0) return "AGENTS.md must mention 'N release-required CI checks' at least once";
  for (const m of mentions) {
    const claimed = Number.parseInt(m[1] ?? "0", 10);
    if (claimed !== actualRequired)
      return `AGENTS.md mentions "${m[0]}" but release.yml REQUIRED has ${actualRequired} entries`;
  }
  return null;
}

/** Pure check: AGENTS.md numbered direct-gate inventory exactly matches release.yml REQUIRED. */
function checkAgentsCiInventory(agents: string, actualNames: readonly string[]): string | null {
  const direct = /Directly release-required[^\n]*:\n([\s\S]*?)\n\nAdditional unprotected checks:/.exec(agents);
  if (!direct) return "AGENTS.md must carry a bounded numbered direct release-required inventory";
  const listed = [...(direct[1] ?? "").matchAll(/^\d+\.\s+`([^`]+)`/gm)].map((match) => match[1] ?? "");
  if (listed.length !== actualNames.length)
    return `AGENTS.md numbered direct inventory has ${listed.length} entries; release.yml REQUIRED has ${actualNames.length}`;
  for (const [index, expected] of actualNames.entries()) {
    if (listed[index] !== expected)
      return `AGENTS.md direct gate #${index + 1} is "${listed[index] ?? "<missing>"}"; expected "${expected}"`;
  }
  const additional =
    /Additional unprotected checks:\n([\s\S]*?)(?=\nLive branch-protection snapshot)/.exec(agents)?.[1] ?? "";
  const additionalNames = [...additional.matchAll(/^- `([^`]+)`/gm)].map((match) => match[1] ?? "");
  for (const name of actualNames) {
    if (additionalNames.includes(name))
      return `AGENTS.md still lists directly required gate "${name}" as an additional unprotected check`;
  }
  return null;
}

describe("docs/code consistency — AI-agent text surfaces + AGENTS.md numeric claims", () => {
  async function countActualTests(): Promise<number> {
    const fs = await import("node:fs/promises");
    const files: string[] = [];
    async function walk(dir: string) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.name.endsWith(".test.ts")) files.push(full);
      }
    }
    await walk(path.join(repoRoot, "tests"));
    let count = 0;
    for (const f of files) {
      const body = await fs.readFile(f, "utf8");
      const matches = [...body.matchAll(/^\s*(?:it|test)\s*[(]/gm)];
      count += matches.length;
    }
    return count;
  }

  async function getActualCounts(): Promise<{
    allTools: number;
    alwaysOn: number;
    ftsOptIn: number;
    diagnostic: number;
    writes: number;
    prompts: number;
  }> {
    const allTools = TOOL_MANIFEST.length;
    const alwaysOn = TOOL_MANIFEST.filter((t) => t.kind === "read").length;
    const ftsOptIn = TOOL_MANIFEST.filter((t) => t.kind === "fts").length;
    const diagnostic = TOOL_MANIFEST.filter((t) => t.kind === "diagnostic").length;
    const writes = TOOL_MANIFEST.filter((t) => t.kind === "write").length;
    const promptsSrc = await read("src/prompts.ts");
    const prompts = registeredNames(promptsSrc, "registerPrompt").size;
    return { allTools, alwaysOn, ftsOptIn, diagnostic, writes, prompts };
  }

  async function requiredCiGates(): Promise<string[]> {
    const releaseYml = await read(".github/workflows/release.yml");
    const m = /REQUIRED="([^"]+)"/.exec(releaseYml);
    if (!m) throw new Error('release.yml must declare REQUIRED="...|..." regex');
    return (m[1] ?? "").split("|").map((gate) => {
      const unescapedGate = gate.replace(/\\([()])/g, "$1");
      return unescapedGate;
    });
  }

  async function countRequiredCiGates(): Promise<number> {
    return (await requiredCiGates()).length;
  }

  async function countPerFileFloors(): Promise<number> {
    const script = await read("scripts/check-per-file-coverage.mjs");
    // v3.9.0-rc.26 (rc.25-audit F1): tolerate MULTI-KEY floor objects. rc.23 added
    // a two-key `"src/ocr.ts": { branches: 60, lines: 40 }`, which the original
    // single-key `{ branches: N }` regex skipped — so this counter returned 10
    // while reality was 11, and AGENTS.md's "10" passed against a wrong number
    // (the exact gate-passes-while-claim-is-wrong shape this file exists to catch).
    const matches = [...script.matchAll(/"src\/[\w./-]+":\s*\{[^}]*\bbranches:\s*\d+[^}]*\}/g)];
    return matches.length;
  }

  // ─── Positive tests (real files must pass) ────────────────────────────

  it("llms.txt and llms-ctx.txt test counts match actual it() count", async () => {
    const actual = await countActualTests();
    for (const file of ["llms.txt", "llms-ctx.txt"]) {
      const err = checkLlmsTestCount(await read(file), actual);
      expect(err, `${file}: ${err ?? ""}`).toBeNull();
    }
  });

  it("llms.txt and llms-ctx.txt tool counts match actual", async () => {
    const counts = await getActualCounts();
    for (const file of ["llms.txt", "llms-ctx.txt"]) {
      const err = checkLlmsToolBreakdown(
        await read(file),
        counts.allTools,
        counts.alwaysOn,
        counts.ftsOptIn + counts.diagnostic,
        counts.writes
      );
      expect(err, `${file}: ${err ?? ""}`).toBeNull();
    }
  });

  it("llms.txt and llms-ctx.txt MCP prompt counts match actual", async () => {
    const counts = await getActualCounts();
    for (const file of ["llms.txt", "llms-ctx.txt"]) {
      const err = checkLlmsPromptCount(await read(file), counts.prompts);
      expect(err, `${file}: ${err ?? ""}`).toBeNull();
    }
  });

  it("llms.txt and llms-ctx.txt release-required counts match release.yml", async () => {
    const actual = await countRequiredCiGates();
    for (const file of ["llms.txt", "llms-ctx.txt"]) {
      const err = checkLlmsCiGates(await read(file), actual);
      expect(err, `${file}: ${err ?? ""}`).toBeNull();
    }
  });

  it("AGENTS.md test count claim (X+ tests) is a valid lower bound", async () => {
    const agents = await read("AGENTS.md");
    const err = checkAgentsTestFloor(agents, await countActualTests());
    expect(err, err ?? "").toBeNull();
    // v3.10.0-rc.28 — also pin AGENTS.md "N tool implementations" (file-tree
    // comment) to the registered tool count; it was stale at 44 until rc.28.
    const counts = await getActualCounts();
    // v3.10.0-rc.32 (audit LOW) — presence-assert (not vacuous-on-deletion).
    const toolImplMatches = [...agents.matchAll(/(\d+)\s+tool implementations\b/g)];
    expect(toolImplMatches.length, 'AGENTS.md must keep the "N tool implementations" note').toBeGreaterThan(0);
    for (const tm of toolImplMatches) {
      expect(
        Number.parseInt(tm[1] ?? "0", 10),
        `AGENTS.md "N tool implementations" must equal ${counts.allTools}`
      ).toBe(counts.allTools);
    }
  });

  it("AGENTS.md per-file branch floor count matches actual entries in scripts/check-per-file-coverage.mjs", async () => {
    const err = checkAgentsPerFileFloors(await read("AGENTS.md"), await countPerFileFloors());
    expect(err, err ?? "").toBeNull();
  });

  it("README.zh.md numeric claims match canonical (tools/prompts exact, tests lower-bound)", async () => {
    // v3.10.0-rc.30 — bilingual README.zh.md is a new docs surface; per the
    // rc.14 rule, the same PR pins its numeric claims. Tools/prompts are exact;
    // the test count is a drift-proof lower bound ("N+ 单元测试") so it stays
    // valid as the suite grows (mirrors AGENTS.md's "X+ tests" convention).
    const zh = await read("README.zh.md");
    const counts = await getActualCounts();
    const actualTests = await countActualTests();
    const toolM = /(\d+)\s*个工具/.exec(zh); // stat line "45 个工具" (table "个生产级工具" doesn't match)
    expect(toolM, "README.zh.md must state the tool count as 'N 个工具'").not.toBeNull();
    expect(Number.parseInt(toolM?.[1] ?? "0", 10)).toBe(counts.allTools);
    const promptM = /(\d+)\s*个 MCP 提示词/.exec(zh);
    expect(promptM, "README.zh.md must state 'N 个 MCP 提示词'").not.toBeNull();
    expect(Number.parseInt(promptM?.[1] ?? "0", 10)).toBe(counts.prompts);
    const testM = /(\d+)\+\s*单元测试/.exec(zh);
    expect(testM, "README.zh.md must state tests as a lower bound 'N+ 单元测试'").not.toBeNull();
    const floor = Number.parseInt(testM?.[1] ?? "0", 10);
    expect(floor, `README.zh.md '${floor}+ 单元测试' exceeds actual ${actualTests}`).toBeLessThanOrEqual(actualTests);
    expect(
      actualTests - floor,
      `README.zh.md test floor ${floor} is >200 below actual ${actualTests} — raise it`
    ).toBeLessThan(200);
  });

  it("README.{es,hi,ar,ru,pt,fr,ja}.md numeric claims match canonical (tools/prompts exact, tests lower-bound)", async () => {
    // v3.10.1 / v3.11.0-rc.2 — the top-language translated READMEs are new docs surfaces; per the
    // rc.14 rule the SAME PR pins their numeric claims, mirroring the rc.30 README.zh.md guard.
    // Tools/prompts exact; tests a drift-proof lower bound ("N+ …") matching each stat line.
    const counts = await getActualCounts();
    const actualTests = await countActualTests();
    const langs: Array<{ file: string; tool: RegExp; prompt: RegExp; test: RegExp }> = [
      { file: "README.es.md", tool: /(\d+)\s*herramientas/, prompt: /(\d+)\s*prompts MCP/, test: /(\d+)\+\s*pruebas/ },
      { file: "README.hi.md", tool: /(\d+)\s*टूल/, prompt: /(\d+)\s*MCP\s*प्रॉम्प्ट/, test: /(\d+)\+\s*यूनिट टेस्ट/ },
      { file: "README.ar.md", tool: /(\d+)\s*أداة/, prompt: /(\d+)\s*موجِّه\s*MCP/, test: /(\d+)\+\s*اختبار/ },
      // v3.11.0-rc.2 — ru/pt/fr/ja join the set (9 total). Russian matches "1329+ модульных
      // тестов"; Japanese the spaced "MCP プロンプト".
      { file: "README.ru.md", tool: /(\d+)\s*инструмент/, prompt: /(\d+)\s*MCP-промпт/, test: /(\d+)\+\s*модульных/ },
      { file: "README.pt.md", tool: /(\d+)\s*ferramentas/, prompt: /(\d+)\s*prompts MCP/, test: /(\d+)\+\s*testes/ },
      { file: "README.fr.md", tool: /(\d+)\s*outils/, prompt: /(\d+)\s*prompts MCP/, test: /(\d+)\+\s*tests/ },
      {
        file: "README.ja.md",
        tool: /(\d+)\s*ツール/,
        prompt: /(\d+)\s*MCP\s*プロンプト/,
        test: /(\d+)\+\s*ユニットテスト/
      },
      // v3.11.3 — ko/de join the set (11 total). Korean states the counts word-first
      // ("도구 46개" / "MCP 프롬프트 19개" / "단위 테스트 1440+개"); German uses the tech
      // anglicisms "Tools" / "MCP-Prompts" / "Unit-Tests". Tests are a "N+" lower bound.
      {
        file: "README.ko.md",
        tool: /도구\s*(\d+)\s*개/,
        prompt: /MCP\s*프롬프트\s*(\d+)\s*개/,
        test: /단위\s*테스트\s*(\d+)\+/
      },
      { file: "README.de.md", tool: /(\d+)\s*Tools/, prompt: /(\d+)\s*MCP-Prompts/, test: /(\d+)\+\s*Unit-Tests/ }
    ];
    for (const l of langs) {
      const md = await read(l.file);
      const toolM = l.tool.exec(md);
      expect(toolM, `${l.file} must state the tool count`).not.toBeNull();
      expect(Number.parseInt(toolM?.[1] ?? "0", 10), `${l.file} tool count`).toBe(counts.allTools);
      const promptM = l.prompt.exec(md);
      expect(promptM, `${l.file} must state the MCP prompt count`).not.toBeNull();
      expect(Number.parseInt(promptM?.[1] ?? "0", 10), `${l.file} prompt count`).toBe(counts.prompts);
      const testM = l.test.exec(md);
      expect(testM, `${l.file} must state tests as a lower bound 'N+ …'`).not.toBeNull();
      const floor = Number.parseInt(testM?.[1] ?? "0", 10);
      expect(floor, `${l.file} test floor exceeds actual ${actualTests}`).toBeLessThanOrEqual(actualTests);
      expect(actualTests - floor, `${l.file} test floor ${floor} is >200 below actual ${actualTests}`).toBeLessThan(
        200
      );
    }
    // v3.11.4-rc.2 (full-audit DOCS-TESTCOUNT-I18N-1) — the tests BADGE is an EXACT, language-
    // NEUTRAL surface (`tests-N%20contracts`) that the lower-bound stat-line check above does NOT
    // cover; the rc.1 1440→1441 bump synced only en/fr and left the translation badges stale at
    // 1440. Guard every README badge (canonical + translations) === the real count so an exact
    // badge can't silently drift again. Translations without a badge are simply skipped.
    const allReadmes = ["README.md", ...langs.map((l) => l.file)];
    let badgesChecked = 0;
    for (const file of allReadmes) {
      const md = await read(file);
      const badge = /tests-(\d+)(?:%20| )contracts/.exec(md);
      if (!badge) continue;
      badgesChecked += 1;
      expect(Number.parseInt(badge[1] ?? "0", 10), `${file} tests badge must equal the real count ${actualTests}`).toBe(
        actualTests
      );
    }
    // non-vacuous: the canonical README + the badge-carrying translations must actually be checked.
    expect(badgesChecked, "at least 2 README test badges must be present + checked").toBeGreaterThanOrEqual(2);
  });

  it("all 11 language READMEs cross-link each other in the switcher (i18n consistency)", async () => {
    // v3.10.1 / v3.11.0-rc.2 — the language switcher is a multi-file surface prone to drift (add a
    // 10th language → forget to update the others). Pin it: each README's <sub> switcher must LINK
    // the other 8 language files and NOT link itself (the current language is bolded, not linked).
    const readmes = [
      "README.md",
      "README.zh.md",
      "README.es.md",
      "README.hi.md",
      "README.ar.md",
      "README.ru.md",
      "README.pt.md",
      "README.fr.md",
      "README.ja.md",
      "README.ko.md",
      "README.de.md"
    ];
    for (const self of readmes) {
      const md = await read(self);
      const switcher = /<sub>([\s\S]*?)<\/sub>/.exec(md)?.[1] ?? "";
      expect(switcher, `${self} must have a <sub>…</sub> language switcher`).not.toBe("");
      for (const other of readmes) {
        const linksOther = switcher.includes(`](./${other})`);
        if (other === self) {
          expect(linksOther, `${self} switcher must NOT link itself — the current language is bolded`).toBe(false);
        } else {
          expect(linksOther, `${self} switcher must link ${other}`).toBe(true);
        }
      }
    }
  });

  it("all translated READMEs are at full SECTION-PARITY with README.md (same H2/H3 count)", async () => {
    // v3.11.3 — the rc.1 i18n audit found zh/es/hi/ar were ABBREVIATED (13 H2 / 1 H3 vs the
    // canonical 15 / 2): they had silently dropped the "Set up in your AI agent", "API reference",
    // and "Example queries" sections while staying GREEN on the numeric + anchor + switcher gates
    // (those check claims/links, never section COMPLETENESS). This structural guard closes that
    // blind spot: every translation must carry the same number of H2 (`## `) and H3 (`### `)
    // headings as the English source, so a future translation can't drift incomplete unnoticed.
    const countHeadings = (md: string, level: 2 | 3): number => {
      const prefix = `${"#".repeat(level)} `;
      return md.split("\n").filter((l) => l.startsWith(prefix) && !l.startsWith(`${prefix}#`)).length;
    };
    const canon = await read("README.md");
    const canonH2 = countHeadings(canon, 2);
    const canonH3 = countHeadings(canon, 3);
    // Within-section CONTENT-block parity: heading-count parity alone let hi/ar keep a PROSE
    // summary where English has a richer block (the rc.2 finding — a translation can have all
    // 15 H2 yet still drop the mermaid diagram or collapse the 46-tool table to one sentence).
    // Pin the two concrete, language-agnostic blocks every complete translation carries:
    //   - the retrieval mermaid diagram (a ```mermaid fence — code, identical across languages)
    //   - the tool table rows that name an `obsidian_*` tool (verbatim, so countable in any script)
    const countMermaid = (md: string): number => (md.match(/```mermaid/g) ?? []).length;
    const countToolRows = (md: string): number =>
      md.split("\n").filter((l) => l.startsWith("|") && /obsidian_/.test(l)).length;
    const canonMermaid = countMermaid(canon);
    const canonToolRows = countToolRows(canon);
    // Sanity: the source itself has a non-trivial section set + content blocks (guards vacuous passes).
    expect(canonH2, "README.md must have >10 H2 sections").toBeGreaterThan(10);
    expect(canonMermaid, "README.md must have a ```mermaid retrieval diagram").toBeGreaterThanOrEqual(1);
    expect(canonToolRows, "README.md must have the per-tool table (>5 obsidian_ rows)").toBeGreaterThan(5);
    const translations = [
      "README.zh.md",
      "README.es.md",
      "README.hi.md",
      "README.ar.md",
      "README.ru.md",
      "README.pt.md",
      "README.fr.md",
      "README.ja.md",
      "README.ko.md",
      "README.de.md"
    ];
    for (const file of translations) {
      const md = await read(file);
      expect(
        countHeadings(md, 2),
        `${file} H2 count must equal README.md (${canonH2}) — a missing section drops it`
      ).toBe(canonH2);
      expect(countHeadings(md, 3), `${file} H3 count must equal README.md (${canonH3})`).toBe(canonH3);
      expect(countMermaid(md), `${file} must keep the mermaid retrieval diagram (README.md has ${canonMermaid})`).toBe(
        canonMermaid
      );
      expect(
        countToolRows(md),
        `${file} must keep the full per-tool table (${canonToolRows} obsidian_ rows in README.md), not a prose summary`
      ).toBe(canonToolRows);
    }
  });

  it("no shipped-stable release is mislabelled `@rc` in any README/llms Releases reel (currency)", async () => {
    // v3.11.3 — the rc.1 relabel of `v3.10` (`@rc`) → `v3.10` stable was an INSTANCE fix: it
    // covered en/ko/de but left fr/ru/pt/ja + llms.txt still advertising the now-stable v3.10
    // line as a pre-release in the Releases highlight reel (the pre-promotion re-sweep caught
    // it). That currency class recurred 3× this release line. v3.10 has shipped to @latest, so
    // NO surface may pair it with `@rc`. Version codes are language-neutral, so this holds
    // across every translation regardless of script.
    const files = [
      "README.md",
      "README.zh.md",
      "README.es.md",
      "README.hi.md",
      "README.ar.md",
      "README.ru.md",
      "README.pt.md",
      "README.fr.md",
      "README.ja.md",
      "README.ko.md",
      "README.de.md",
      "llms.txt",
      "llms-ctx.txt"
    ];
    // `v3.10` optionally + `+`, optional backtick/space, a half- OR full-width open paren,
    // optional space/backtick, then `@rc` — the exact shape of the stale label.
    const STALE = /v3\.10`?\+?[\s`]*[(（][\s`]*@rc/;
    // Non-vacuous: the canonical reel DOES mention v3.10, so absence-of-@rc is meaningful.
    const canon = await read("README.md");
    expect(/v3\.10/.test(canon), "README.md Releases reel must mention v3.10").toBe(true);
    expect(STALE.test("`v3.10` (`@rc`)"), "the STALE detector must fire on the known bad shape").toBe(true);
    for (const file of files) {
      const md = await read(file);
      expect(STALE.test(md), `${file} must NOT label shipped-stable v3.10 as @rc (it is @latest-stable)`).toBe(false);
    }
  });

  it("AGENTS.md 'N release-required CI checks' matches release.yml REQUIRED count", async () => {
    const agents = await read("AGENTS.md");
    const actualNames = await requiredCiGates();
    const err = checkAgentsCiGates(agents, actualNames.length) ?? checkAgentsCiInventory(agents, actualNames);
    expect(err, err ?? "").toBeNull();
  });

  // ─── NEGATIVE control tests (rc.15 M-3): intentionally-drifted fixtures
  // must trigger non-null error. Without these, the positive tests above
  // could silently pass against a regex that happens to match anything
  // (e.g. typo in the pattern), which is the trivial-pass class.
  // Pattern matches v3.6.4 NEGATIVE-control rule + peek-meta.test.ts.

  it("NEGATIVE: checkLlmsTestCount catches drift", () => {
    // Claim 100, actual 855 → must fail
    expect(checkLlmsTestCount("- 100 unit tests passing", 855)).toMatch(/100.*855|855.*100/);
    // Missing claim entirely → must fail
    expect(checkLlmsTestCount("no test claim here", 855)).toMatch(/must declare/);
    // Matching claim → must pass
    expect(checkLlmsTestCount("- 855 unit tests passing", 855)).toBeNull();
  });

  it("NEGATIVE: checkLlmsToolBreakdown catches drift in any of 4 fields", () => {
    const good = "44 tools (33 always-on read + 4 opt-in + 7 gated writes)";
    expect(checkLlmsToolBreakdown(good, 44, 33, 4, 7)).toBeNull();
    // Drift in total
    expect(checkLlmsToolBreakdown(good, 45, 33, 4, 7)).toMatch(/total/);
    // Drift in always-on
    expect(checkLlmsToolBreakdown(good, 44, 32, 4, 7)).toMatch(/always-on/);
    // Drift in opt-in
    expect(checkLlmsToolBreakdown(good, 44, 33, 5, 7)).toMatch(/opt-in/);
    // Drift in writes
    expect(checkLlmsToolBreakdown(good, 44, 33, 4, 8)).toMatch(/writes/);
    // Missing claim
    expect(checkLlmsToolBreakdown("no breakdown", 44, 33, 4, 7)).toMatch(/must declare/);
  });

  it("NEGATIVE: checkLlmsPromptCount catches drift", () => {
    expect(checkLlmsPromptCount("19 MCP prompts", 19)).toBeNull();
    expect(checkLlmsPromptCount("20 MCP prompts", 19)).toMatch(/prompts/);
    expect(checkLlmsPromptCount("no prompt claim", 19)).toMatch(/must declare/);
  });

  it("NEGATIVE: checkLlmsCiGates catches drift", () => {
    expect(checkLlmsCiGates("11 release-required CI checks", 11)).toBeNull();
    expect(checkLlmsCiGates("10 release-required CI checks", 11)).toMatch(/10.*11/);
    expect(checkLlmsCiGates("no gates claim", 11)).toMatch(/must declare/);
  });

  it("NEGATIVE: checkAgentsTestFloor catches floor above actual + missing claim", () => {
    // Exact match → pass
    expect(checkAgentsTestFloor("855+ tests", 855)).toBeNull();
    // Floor slightly below actual (within 50 threshold) → pass
    expect(checkAgentsTestFloor("840+ tests", 855)).toBeNull(); // 15 below — within threshold
    // Floor far below actual (>= 50 below) → fail
    expect(checkAgentsTestFloor("800+ tests", 855)).toMatch(/bump the floor/); // 55 below — exceeds threshold
    // Floor above actual → fail
    expect(checkAgentsTestFloor("900+ tests", 855)).toMatch(/above reality/);
    // Missing claim → fail
    expect(checkAgentsTestFloor("no floor claim", 855)).toMatch(/must declare/);
  });

  it("NEGATIVE: checkAgentsPerFileFloors catches drift", () => {
    expect(checkAgentsPerFileFloors("10 per-file branch floors enforced", 10)).toBeNull();
    expect(checkAgentsPerFileFloors("11 per-file branch floors", 10)).toMatch(/11/);
    expect(checkAgentsPerFileFloors("no floor claim", 10)).toMatch(/must declare/);
  });

  it("NEGATIVE: checkAgentsCiGates catches ANY drifted mention", () => {
    // All match → pass
    expect(checkAgentsCiGates("11 release-required CI checks, 11 release-required CI checks", 11)).toBeNull();
    // First mention drifts → fail
    expect(checkAgentsCiGates("10 release-required CI checks, 11 release-required CI checks", 11)).toMatch(/10/);
    // Last mention drifts → fail (multiple-mention coverage)
    expect(checkAgentsCiGates("11 release-required CI checks, 10 release-required CI checks", 11)).toMatch(/10/);
    // Zero mentions → fail
    expect(checkAgentsCiGates("no claim", 11)).toMatch(/at least once/);

    const exactInventory =
      "Directly release-required (all run on PRs):\n" +
      "1. `lint` — lint\n" +
      "2. `docker` — image smoke\n\n" +
      "Additional unprotected checks:\n" +
      "- `test-macos` is advisory.\n\n" +
      "Live branch-protection snapshot";
    expect(checkAgentsCiInventory(exactInventory, ["lint", "docker"])).toBeNull();
    expect(
      checkAgentsCiInventory(replaceExactly(exactInventory, "2. `docker`", "2. `smoke`"), ["lint", "docker"])
    ).toMatch(/expected "docker"/);
    expect(
      checkAgentsCiInventory(
        replaceExactly(exactInventory, "- `test-macos` is advisory.", "- `docker` is not branch-protected."),
        ["lint", "docker"]
      )
    ).toMatch(/additional unprotected/);
  });

  // v3.11.0-rc.8 (pre-promotion audit LOW) — CITATION.cff `version` tracks the @latest
  // STABLE line (its own stated contract) but is deliberately NOT in
  // check-version-consistency.mjs (which pins the in-flight rc), so it silently drifted
  // at v3.9.1 across two stable promotions. Pin it to the newest NON-rc CHANGELOG heading
  // so the next stable promotion can't forget to bump it.
  it("CITATION.cff version equals the latest STABLE release in CHANGELOG (drift guard)", async () => {
    const changelog = await read("CHANGELOG.md");
    // First heading of the form `## [X.Y.Z]` with NO prerelease suffix = the latest stable
    // (the `-rc.N` headings above it don't match — the `]` isn't immediately after the patch).
    const stable = changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m);
    expect(stable, "a stable (non-prerelease) CHANGELOG heading must exist").not.toBeNull();
    const latestStable = (stable as RegExpMatchArray)[1];
    const cff = await read("CITATION.cff");
    const v = cff.match(/^version:\s*"([^"]+)"/m);
    expect(v, "CITATION.cff must declare a version").not.toBeNull();
    expect(
      (v as RegExpMatchArray)[1],
      `CITATION.cff version must equal the latest STABLE release ${latestStable} (its own tracking rule) — bump version + date-released at each stable promotion`
    ).toBe(latestStable);
  });
});

// v4 PR A — the deleted npm dist-tag policy script's guarantees now live in OIA
// Check 11 ("retired npm channel claims stay frozen history"). Every rejection kind
// gets its own causal negative control on an isolated repository copy, and the real
// documentation must stay clean. The injected line is padded with blank lines so the
// detector's ±2-line framing window sees only the injected text.
describe("OIA Check 11 — retired npm channel claims stay frozen history", () => {
  const injectedFile = "SUPPORT.md";
  let tempRoot = "";
  let fixtureRoot = "";
  let originalInjected = "";

  const runOia = (): string => {
    const result = spawnSync(process.execPath, [path.join(fixtureRoot, "scripts/oia-walk.mjs"), "--allow"], {
      cwd: fixtureRoot,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(result.error, output).toBeUndefined();
    expect(result.signal, output).toBeNull();
    expect(output, "the isolated OIA run must reach its report footer").toContain("[oia-walk] Report complete:");
    return output;
  };

  const outputWithInjectedLine = async (line: string): Promise<string> => {
    await fs.writeFile(path.join(fixtureRoot, injectedFile), `${line}\n\n\n${originalInjected}`);
    return runOia();
  };

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-oia-npm-channel-"));
    fixtureRoot = path.join(tempRoot, "repo");
    const excludedRoots = new Set([".git", "coverage", "dist", "node_modules"]);
    await fs.cp(repoRoot, fixtureRoot, {
      recursive: true,
      filter(source) {
        const relative = path.relative(repoRoot, source);
        const topLevel = relative.split(path.sep)[0] ?? "";
        return relative === "" || !excludedRoots.has(topLevel);
      }
    });
    // OIA Check 4f parses executable TypeScript with the installed compiler, so the
    // fixture needs the checkout's read-only dependency tree.
    await fs.symlink(path.join(repoRoot, "node_modules"), path.join(fixtureRoot, "node_modules"), "dir");
    await refreshVitestBootstrapFixtureReceipt(fixtureRoot);
    originalInjected = await fs.readFile(path.join(fixtureRoot, injectedFile), "utf8");
  }, 120_000);

  afterAll(async () => {
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
  }, 60_000);

  it("NEGATIVE: an unframed @rc channel claim is reported as a retired channel", async () => {
    const output = await outputWithInjectedLine("The `@rc` channel ships v4.0.0-rc.8 today.");
    expect(output).toContain(`[NPM-CHANNEL-RETIRED] ${injectedFile}:1`);
  }, 120_000);

  it("NEGATIVE: an unframed @latest channel claim is reported as a retired channel", async () => {
    const output = await outputWithInjectedLine("The `@latest` channel ships v3.11.6 today.");
    expect(output).toContain(`[NPM-CHANNEL-RETIRED] ${injectedFile}:1`);
  }, 120_000);

  it("NEGATIVE: a framed claim that names a non-frozen version is reported", async () => {
    const output = await outputWithInjectedLine("npm is frozen: the `@rc` channel stays at v3.10.0 forever.");
    expect(output).toContain(`[NPM-CHANNEL-FROZEN-VERSION] ${injectedFile}:1`);
  }, 120_000);

  it("NEGATIVE: an unframed npm install instruction for the package is reported", async () => {
    const output = await outputWithInjectedLine("Run `npm install -g @oomkapwn/enquire-mcp` to install the release.");
    expect(output).toContain(`[NPM-CHANNEL-RETIRED] ${injectedFile}:1`);
  }, 120_000);

  it("a frozen-history framing that names the frozen versions is accepted", async () => {
    const output = await outputWithInjectedLine(
      "npm publication is frozen: `@rc` stays at v4.0.0-rc.3 and `@latest` at v3.11.6."
    );
    expect(output).not.toContain(`[NPM-CHANNEL-RETIRED] ${injectedFile}:`);
    expect(output).not.toContain(`[NPM-CHANNEL-FROZEN-VERSION] ${injectedFile}:`);
  }, 120_000);

  it("the real documentation carries no retired-channel finding", async () => {
    await fs.writeFile(path.join(fixtureRoot, injectedFile), originalInjected);
    const output = runOia();
    expect(output).not.toContain("[NPM-CHANNEL-RETIRED]");
    expect(output).not.toContain("[NPM-CHANNEL-FROZEN-VERSION]");
  }, 120_000);
});
