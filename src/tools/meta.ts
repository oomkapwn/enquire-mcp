import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { hasUnterminatedFrontmatterBlock, parseFrontmatter } from "../frontmatter.js";
import { foldName, foldTag, lookupFoldedAny, lookupFoldedKey } from "../name-fold.js";
import { INLINE_TAG_RE, scanWikilinkInners, stripCodeAndInline } from "../parser.js";
import { assertEmbedDbFilePath } from "../persistence-path.js";
import {
  MAX_RESEARCH_SUBQUERIES,
  normalizeResearchQueries,
  type ResearchQueryTrace,
  selectResearchEvidence
} from "../research-protocol.js";
import { iterateBodyLines } from "../structure.js";
import type { FileEntry, Vault } from "../vault.js";
import { stripTrailingLineEnds } from "../wildcard-match.js";
import { listExactScanEntries } from "./limits.js";
import { getBacklinks, getRecentEdits } from "./read.js";
import { type SearchHybridHit, searchHybrid } from "./search.js";
import { resolveTarget } from "./write.js";

// ─── obsidian_validate_note_proposal (v0.12 anti-slop validator) ─────────────
// Closes the #1 user-pain finding: LLM-generated notes arrive structurally
// broken — bad YAML, fake wikilinks, inconsistent tags — and users spend
// minutes reformatting per note. This tool is called BEFORE create/append:
// the LLM proposes a draft, we lint it against the live vault, return
// errors/warnings/suggestions, and the LLM can fix-and-retry without ever
// writing a broken note.

/**
 * Arguments for {@link validateNoteProposal}.
 *
 * Pre-write validator — never mutates disk regardless of `mode`. The mode
 * only controls how the validator reports path collisions.
 */
export interface ValidateProposalArgs {
  /** Vault-relative path the LLM intends to write to (e.g. "Inbox/idea.md"). */
  path: string;
  /** Full proposed markdown content including any frontmatter block. */
  content: string;
  /** "create" (default) → fail if path exists. "overwrite" / "append" → ok if exists. */
  mode?: "create" | "overwrite" | "append";
}

/**
 * Structured validation report returned by {@link validateNoteProposal}.
 *
 * `ok` is true iff `errors` is empty — warnings don't block the agent.
 * `wikilinks[*].suggestions` carry did-you-mean hints for broken links so
 * the LLM can fix-and-retry without writing a broken note.
 */
export interface ValidateProposalResult {
  ok: boolean;
  proposed_path: string;
  mode: "create" | "overwrite" | "append";
  errors: Array<{ kind: string; message: string }>;
  warnings: Array<{ kind: string; message: string; suggestion?: string }>;
  yaml: {
    parsed: boolean;
    error: string | null;
    keys: string[];
    /** v3.11.0-rc.11 (rc.9-audit L4) — true if the frontmatter is valid YAML but NOT
     *  a mapping (a bare scalar / sequence), which `frontmatter_set` refuses (rc.64).
     *  Surfaced so an agent isn't surprised by a later refusal after a green validate. */
    coerced: boolean;
  };
  wikilinks: Array<{
    raw: string;
    target: string;
    status: "resolved" | "broken" | "ambiguous";
    resolved_path: string | null;
    suggestions: string[];
  }>;
  tags: Array<{
    name: string;
    status: "existing" | "new";
  }>;
  collision: {
    kind: "none" | "path-exists" | "title-exists-elsewhere";
    existing_path?: string;
  };
}

const MAX_VALIDATE_CONTENT_CODE_UNITS = 1_000_000;
const MAX_VALIDATE_WIKILINKS = 10_000;
const MAX_VALIDATE_SUGGESTION_COMPARISONS = 50_000;
/** Longest broken target that still earns did-you-mean ranking.
 *
 *  The comparison budget above counts candidate x target PAIRS as if each pair were
 *  O(1). Each pair actually costs O(|target|), because the scoring chain runs
 *  `includes` against the target itself — and nothing capped a SINGLE target, only
 *  the whole submitted body (1 MB) and the number of links. So one 1 MB target bought
 *  a full-megabyte scan per candidate: measured at 8 s of blocked event loop on a
 *  50,000-note vault, from one call to an always-on read-only tool, which is a remote
 *  stall for every other client on the same server.
 *
 *  Dividing the budget by the target count made concentration OPTIMAL for an
 *  attacker: k targets of size 1MB/k cost 50_000 x 1MB / k, maximised at k = 1.
 *
 *  A cap is the honest fix rather than a smaller budget, because a target this long
 *  cannot be a plausible note name — the longest filename any filesystem here accepts
 *  is 255 bytes. The link is still reported as broken; only the typo hint is skipped. */
const MAX_VALIDATE_SUGGESTION_TARGET_CODE_UNITS = 1024;

interface ValidationSuggestionBatch {
  byTarget: Map<string, string[]>;
  truncated: boolean;
  candidatesPerTarget: number;
}

/** Find only the proposed tag identities in one already-admitted exact vault snapshot. */
async function existingProposedTags(
  vault: Vault,
  entries: readonly FileEntry[],
  proposedTags: ReadonlySet<string>
): Promise<Set<string>> {
  const remaining = new Set([...proposedTags].map((tag) => foldTag(tag)));
  const existing = new Set<string>();
  if (remaining.size === 0) return existing;

  for (const entry of entries) {
    const { parsed } = await vault.readNoteUncached(entry.absPath, entry.mtimeMs);
    for (const tag of parsed.tags) {
      const folded = foldTag(tag);
      if (!remaining.delete(folded)) continue;
      existing.add(folded);
    }
    if (remaining.size === 0) break;
  }
  return existing;
}

/** Rank typo hints for every distinct broken target under one shared budget. */
function validationSuggestions(entries: readonly FileEntry[], targets: readonly string[]): ValidationSuggestionBatch {
  const uniqueTargets = [...new Set(targets)];
  const byTarget = new Map<string, string[]>();
  if (uniqueTargets.length === 0) return { byTarget, truncated: false, candidatesPerTarget: entries.length };

  // Candidate folding is O(vault) once, not once per broken target.
  const candidates = entries.map((entry, order) => ({
    path: entry.relPath,
    base: foldName(stripMd(entry.basename)),
    rel: foldName(entry.relPath),
    order
  }));
  const candidatesPerTarget = Math.min(
    candidates.length,
    Math.floor(MAX_VALIDATE_SUGGESTION_COMPARISONS / uniqueTargets.length)
  );

  for (const target of uniqueTargets) {
    const lower = foldName(target.replace(/\.md$/iu, ""));
    // Bound the per-pair cost, not just the pair count. See the constant's note.
    if (lower.length > MAX_VALIDATE_SUGGESTION_TARGET_CODE_UNITS) {
      byTarget.set(target, []);
      continue;
    }
    const top: Array<{ path: string; score: number; order: number }> = [];
    for (let index = 0; index < candidatesPerTarget; index++) {
      const candidate = candidates[index];
      if (!candidate) continue;
      let score = 0;
      if (candidate.base === lower) score = 100;
      else if (candidate.base.startsWith(lower) || lower.startsWith(candidate.base)) score = 70;
      else if (candidate.base.includes(lower) || lower.includes(candidate.base)) score = 50;
      else if (candidate.rel.includes(lower)) score = 30;
      if (score === 0) continue;
      top.push({ path: candidate.path, score, order: candidate.order });
      top.sort((left, right) => right.score - left.score || left.order - right.order);
      if (top.length > 3) top.pop();
    }
    byTarget.set(
      target,
      top.map((candidate) => candidate.path)
    );
  }
  return { byTarget, truncated: candidatesPerTarget < candidates.length, candidatesPerTarget };
}

/**
 * Pre-write validator — lint an LLM-proposed note against the live vault
 * before writing.
 *
 * The "anti-slop" first call: the LLM proposes a draft, this validator
 * checks YAML / wikilinks / tags / path-collision against the vault, and
 * returns structured `errors[]` + `warnings[]`. The LLM can fix-and-retry
 * via the same call, finally invoking {@link createNote} / {@link appendToNote}
 * only after the validator reports `ok: true`. Read-only — never mutates
 * disk. Always returns a structured result for ANY input, even malformed —
 * path-traversal errors become `kind: "path-traversal"` errors rather than
 * exceptions.
 *
 * Proposed-tag existence is checked against the same complete, walker-bounded
 * vault snapshot used for wikilink resolution. The validator never treats the
 * ranked, capped `listTags` dashboard view as proof that a tag is absent.
 *
 * v3.7.16 P2-14 — errors[] now includes `path-excluded` when the
 * proposed destination is blocked by `--exclude-glob` / `--read-paths`.
 * Pre-3.7.16 the validator passed structurally-valid proposals into
 * excluded destinations; the actual write would then fail at runtime.
 * Pre-write parity with `writeNote` / `createNote` is the new contract.
 *
 * v4.0.0 (own-diff re-sweep, D-02 F4) — warnings[] also includes
 * `frontmatter-unterminated` when the proposed content opens a frontmatter block it never
 * closes: that content parses green, and `obsidian_frontmatter_set` refuses such a note.
 *
 * @param vault - The vault.
 * @param args - {@link ValidateProposalArgs}. `path` + `content` required.
 * @returns A {@link ValidateProposalResult} with `ok`, `errors`, `warnings`,
 *   YAML parse status, per-wikilink resolution, tag classification, and
 *   collision detection. Possible `errors[].kind` values include
 *   `path-traversal`, `path-excluded` (v3.7.16+), `yaml-invalid`,
 *   plus the wikilink / tag / collision categories.
 * @example
 * ```ts
 * const v = await validateNoteProposal(vault, {
 *   path: "Inbox/draft.md",
 *   content: "---\nstatus: draft\n---\n# Title\n\n[[Bar]] is broken.",
 *   mode: "create"
 * });
 * if (!v.ok) {
 *   for (const e of v.errors) console.error(e.kind, e.message);
 * }
 * ```
 */
export async function validateNoteProposal(vault: Vault, args: ValidateProposalArgs): Promise<ValidateProposalResult> {
  await vault.ensureExists();
  if (args.content.length > MAX_VALIDATE_CONTENT_CODE_UNITS) {
    throw new RangeError(`content exceeds ${MAX_VALIDATE_CONTENT_CODE_UNITS} UTF-16 code units`);
  }
  const mode = args.mode ?? "create";
  const errors: Array<{ kind: string; message: string }> = [];
  const warnings: Array<{ kind: string; message: string; suggestion?: string }> = [];

  // 1. Path sanity. resolveInside throws on traversal — capture as error,
  //    don't let it propagate as a generic exception (the validator should
  //    return a structured result for ANY input).
  let normalizedPath = args.path.toLowerCase().endsWith(".md") ? args.path : `${args.path}.md`;
  let absPath: string | null = null;
  try {
    absPath = vault.resolveInside(normalizedPath);
    normalizedPath = vault.toRel(absPath);
  } catch (err) {
    errors.push({
      kind: "path-traversal",
      message: err instanceof Error ? err.message : String(err)
    });
  }

  // v3.7.16 P2-14 — privacy-filter check. Pre-3.7.16 the validator only
  // checked structural concerns (traversal, YAML, wikilinks) and gave a
  // green light for proposals into excluded destinations — the actual
  // write would then fail at runtime with "destination is excluded by ...".
  // The pre-write validator is supposed to be the dry-run check before
  // calling createNote/appendToNote, so it should return the privacy
  // verdict too. Adds `path-excluded` error class.
  if (absPath !== null) {
    const exclusion = vault.exclusionReason(normalizedPath);
    if (exclusion !== null) {
      errors.push({
        kind: "path-excluded",
        message: `Destination is excluded by ${exclusion}: ${normalizedPath}`
      });
    } else {
      try {
        const canonicalPath = await vault.canonicalRelForPrivacyCheckPublic(absPath);
        const physicalExclusion = vault.exclusionReason(canonicalPath);
        if (physicalExclusion !== null) {
          errors.push({
            kind: "path-excluded",
            message: `Destination is excluded by ${physicalExclusion}: ${canonicalPath}`
          });
        }
      } catch (err) {
        errors.push({
          kind: "path-excluded",
          message: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  // 2. YAML parse via the shared frontmatter module (the same parser used at write time).
  const yamlReport = { parsed: false, error: null as string | null, keys: [] as string[], coerced: false };
  let bodyAfterFm = args.content;
  try {
    const parsed = parseFrontmatter(args.content);
    yamlReport.parsed = true;
    yamlReport.keys = Object.keys(parsed.data ?? {});
    bodyAfterFm = parsed.content;
    // v3.11.0-rc.11 (rc.9-audit L4) — a valid-YAML-but-non-mapping frontmatter (bare
    // scalar / sequence) is coerced to {} here; frontmatter_set will REFUSE it (rc.64).
    // Surface it so an agent that validates green isn't surprised by a later refusal.
    yamlReport.coerced = parsed.coerced === true;
    if (yamlReport.coerced) {
      warnings.push({
        kind: "frontmatter-non-mapping",
        message:
          "Frontmatter is valid YAML but not a key/value mapping (a bare scalar or list); obsidian_frontmatter_set will refuse to edit it.",
        suggestion: "Use a `key: value` mapping block if you intend to set frontmatter fields."
      });
    }
    // v4.0.0 (own-diff re-sweep, D-02 F4) — an opened-but-unclosed block parses green here:
    // the rest of the note becomes the YAML block and the body comes back EMPTY, so with a
    // comment-only rest neither the malformed-YAML nor the non-mapping signal fires and the
    // proposal validates `ok` before obsidian_frontmatter_set refuses it. Surface it so a
    // clean validate never hides that later refusal.
    if (hasUnterminatedFrontmatterBlock(args.content)) {
      warnings.push({
        kind: "frontmatter-unterminated",
        message:
          "Frontmatter is opened with `---` and never closed; obsidian_frontmatter_set will refuse to edit such a note.",
        suggestion: "Add the closing `---` line, or remove the opening delimiter."
      });
    }
  } catch (err) {
    yamlReport.error = err instanceof Error ? err.message : String(err);
    errors.push({ kind: "yaml-invalid", message: `YAML frontmatter could not be parsed: ${yamlReport.error}` });
  }

  // v3.11.5-rc.3 (post-rc.2 re-sweep, PARSER-DESYNC class) — sanitize (strip fenced +
  // inline code) before scanning for the proposed note's wikilinks + inline tags, matching
  // the canonical parseNote. Pre-rc.3 both scans ran on `bodyAfterFm` (frontmatter-stripped
  // only), so a `[[link]]` / `#tag` whose only occurrence is inside a ``` fence was reported
  // as a real (broken-link / proposed-tag) finding — a false positive vs Obsidian semantics.
  const sanitizedBodyAfterFm = stripCodeAndInline(bodyAfterFm);

  // 3. Wikilink resolution against one exact, walker-bounded vault snapshot.
  const all = await listExactScanEntries(vault, undefined, "obsidian_validate_note_proposal");
  const pendingLinks: Array<{ raw: string; target: string; match: FileEntry | null }> = [];
  const missingTargets: string[] = [];
  for (const innerRaw of scanWikilinkInners(sanitizedBodyAfterFm, false)) {
    if (pendingLinks.length >= MAX_VALIDATE_WIKILINKS) {
      throw new RangeError(`proposal exceeds ${MAX_VALIDATE_WIKILINKS} wikilinks`);
    }
    const raw = `[[${innerRaw}]]`;
    const inner = innerRaw.trim();
    if (!inner) continue;
    // Strip alias / section / block to get the bare target name.
    const beforePipe = inner.split("|")[0] ?? "";
    const beforeHash = beforePipe.split("#")[0] ?? "";
    const target = beforeHash.split("^")[0]?.trim() ?? "";
    if (!target) continue;
    const match = findBestMatch(all, target, normalizedPath);
    pendingLinks.push({ raw, target, match });
    if (!match) missingTargets.push(target);
  }

  // Fold candidate identities once and share one hard comparison budget across
  // every distinct miss. This prevents K attacker-chosen broken links from
  // triggering K complete vault reranks while preserving exact resolution.
  const suggestionBatch = validationSuggestions(all, missingTargets);
  if (suggestionBatch.truncated) {
    warnings.push({
      kind: "suggestion-budget",
      message:
        `Did-you-mean search inspected ${suggestionBatch.candidatesPerTarget} candidates per distinct broken target ` +
        `(shared ${MAX_VALIDATE_SUGGESTION_COMPARISONS}-comparison budget); link resolution remains exact but suggestions may be incomplete.`
    });
  }

  const wikilinks: ValidateProposalResult["wikilinks"] = [];
  for (const { raw, target, match } of pendingLinks) {
    if (match) {
      wikilinks.push({
        raw,
        target,
        status: "resolved",
        resolved_path: match.relPath,
        suggestions: []
      });
    } else {
      const suggestions = suggestionBatch.byTarget.get(target) ?? [];
      wikilinks.push({
        raw,
        target,
        status: "broken",
        resolved_path: null,
        suggestions
      });
      warnings.push({
        kind: "broken-wikilink",
        message: `[[${target}]] does not resolve to any existing note`,
        ...(suggestions.length ? { suggestion: `Closest matches: ${suggestions.join(", ")}` } : {})
      });
    }
  }

  // 4. Tag pre-classification (existing vs new).
  const proposedTagsRaw = new Set<string>();
  // Frontmatter tags.
  const fmData = yamlReport.parsed ? parseFrontmatter(args.content).data : {};
  // v3.11.0-rc.13 (rc.12-audit AUD-03) — fold the `tags`/`tag` KEY (producer sibling of H1).
  const fmTags = lookupFoldedAny(fmData, ["tags", "tag"]);
  if (Array.isArray(fmTags)) {
    for (const t of fmTags) if (typeof t === "string" && t) proposedTagsRaw.add(t.replace(/^#/, ""));
  } else if (typeof fmTags === "string" && fmTags) {
    for (const t of fmTags.split(/[\s,]+/)) if (t) proposedTagsRaw.add(t.replace(/^#/, ""));
  }
  // Inline tags. v3.11.0-rc.10 (M1) — shared INLINE_TAG_RE (was a byte-identical
  // copy of parser's) + NFC-normalize BEFORE matching so a composable NFD mark
  // becomes a letter; `\p{M}` keeps marks that have no canonical composition.
  for (const m of sanitizedBodyAfterFm.normalize("NFC").matchAll(INLINE_TAG_RE)) {
    if (m[1]) proposedTagsRaw.add(m[1]);
  }
  // `listTags` is intentionally a ranked dashboard slice (at most 2000 rows),
  // not an existence oracle. Reuse the complete, bounded snapshot admitted for
  // wikilink resolution and scan only until every proposed folded identity is
  // found. A real tag can therefore never become "new" merely because 2000
  // more-frequent/alphabetically-earlier tags precede it.
  const existingTags = await existingProposedTags(vault, all, proposedTagsRaw);
  const tags: ValidateProposalResult["tags"] = [];
  for (const t of proposedTagsRaw) {
    const status = existingTags.has(foldTag(t)) ? "existing" : "new";
    tags.push({ name: t, status });
    if (status === "new") {
      warnings.push({
        kind: "new-tag",
        message: `#${t} is new — no matching tag exists in the complete bounded vault scan`
      });
    }
  }

  // 5. Path collision check.
  let collision: ValidateProposalResult["collision"] = { kind: "none" };
  if (absPath) {
    try {
      await vault.stat(absPath);
      // Path exists.
      if (mode === "create") {
        errors.push({
          kind: "path-collision",
          message: `Note already exists at ${normalizedPath} (mode="create" refuses overwrite)`
        });
      }
      collision = { kind: "path-exists", existing_path: normalizedPath };
    } catch {
      // Path doesn't exist — try title collision (an existing note at a different path).
      const titleFromBasename = stripMd(path.basename(normalizedPath));
      const foldedTitle = foldName(titleFromBasename);
      const existing = all.find((entry) => foldName(stripMd(entry.basename)) === foldedTitle) ?? null;
      if (existing && existing.relPath !== normalizedPath) {
        warnings.push({
          kind: "title-collision",
          message: `A note titled "${titleFromBasename}" already exists at ${existing.relPath} — proceeding will create a same-titled file at a different path`,
          suggestion: existing.relPath
        });
        collision = { kind: "title-exists-elsewhere", existing_path: existing.relPath };
      }
    }
  }

  return {
    ok: errors.length === 0,
    proposed_path: normalizedPath,
    mode,
    errors,
    warnings,
    yaml: yamlReport,
    wikilinks,
    tags,
    collision
  };
}

// ─── obsidian_lint_wiki (v1.5 — Karpathy LLM-Wiki lint workflow) ─────────────
// Karpathy's gist (gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
// names three workflows for an LLM-maintained wiki: ingest, query, lint. We had
// the ingest+query primitives (create_note + search/find_similar/etc.) since
// 0.13. lint completes the trio in one tool call: orphans, broken links, stub
// pages, stale claims, and "concept mentioned in N+ notes but missing its own
// page." Each finding is shaped so the agent can fix it via existing tools
// (validate_note_proposal → create_note / append_to_note / rename_note).

/**
 * Arguments for {@link lintWiki}. All optional with sensible defaults.
 */
export interface LintWikiArgs {
  /** Folder to restrict the lint to (default: whole vault). */
  folder?: string;
  /** Word count below which a note is considered a "stub". Default 100. */
  stub_word_threshold?: number;
  /** A note is "stale" if its frontmatter `last_reviewed` (or mtime if missing)
   *  is older than this many days. Default 365. */
  stale_days?: number;
  /** A capitalised n-gram mentioned by ≥ N distinct notes but not having its
   *  own page is flagged as a concept candidate. Default 3. */
  concept_min_mentions?: number;
  /** Cap on each finding-bucket so the response stays bounded. Default 50. */
  max_per_bucket?: number;
}

/**
 * One lint finding. `details` carries kind-specific context (word count for
 * stubs, mention sources for concepts, etc.). `suggestion` is an action
 * hint the agent can paraphrase to the user.
 */
export interface LintWikiFinding {
  /** Lint category. */
  kind: "orphan" | "broken-link" | "stub" | "stale" | "concept-without-page";
  /** Vault-relative path of the offending note (absent on concept candidates). */
  path?: string;
  /** Human-readable description of the issue. */
  message: string;
  /** Action hint for fixing. */
  suggestion?: string;
  /** Kind-specific payload (word_count, mention_count, sources, etc.). */
  details?: Record<string, unknown>;
}

/**
 * Envelope returned by {@link lintWiki}.
 *
 * `summary` carries truncated counts (capped at `max_per_bucket`); use it
 * for the agent's headline message. `findings` carries the per-issue list.
 */
export interface LintWikiResult {
  scope: string;
  scanned: number;
  generated_at: string;
  summary: {
    orphans: number;
    broken_links: number;
    stubs: number;
    stale: number;
    concept_candidates: number;
  };
  findings: {
    orphans: LintWikiFinding[];
    broken_links: LintWikiFinding[];
    stubs: LintWikiFinding[];
    stale: LintWikiFinding[];
    concept_candidates: LintWikiFinding[];
  };
}

/**
 * Karpathy-style LLM-Wiki lint — single-call audit of orphans, broken
 * links, stubs, stale notes, and concept candidates.
 *
 * Implements the "lint" workflow from Karpathy's LLM-Wiki gist (which named
 * ingest/query/lint as the three primitives). Returns five finding buckets,
 * each capped to `max_per_bucket` for bounded responses. Findings are
 * shaped so the agent can act on them via existing tools
 * ({@link validateNoteProposal} → {@link createNote} / {@link appendToNote} /
 * {@link renameNote}).
 *
 * Concept candidates use a capitalised-phrase heuristic: 1-3 CapitalCase
 * tokens that appear in ≥ `concept_min_mentions` notes but don't have a
 * page of their own. Stop-words ("The", "This", etc.) at phrase start are
 * dropped.
 *
 * @param vault - The vault.
 * @param args - {@link LintWikiArgs}. All optional with documented defaults.
 * @returns A {@link LintWikiResult} with summary counts + per-bucket findings.
 * @throws {VaultPathError} If `folder` resolves outside the vault.
 * @example
 * ```ts
 * const lint = await lintWiki(vault, {
 *   folder: "Wiki",
 *   stub_word_threshold: 50,
 *   stale_days: 180
 * });
 * console.log(`Orphans: ${lint.summary.orphans}, Stubs: ${lint.summary.stubs}`);
 * for (const f of lint.findings.broken_links) console.log(f.message);
 * ```
 */
export async function lintWiki(vault: Vault, args: LintWikiArgs): Promise<LintWikiResult> {
  await vault.ensureExists();
  const stubThreshold = args.stub_word_threshold ?? 100;
  const staleDays = args.stale_days ?? 365;
  const conceptMinMentions = args.concept_min_mentions ?? 3;
  const cap = args.max_per_bucket ?? 50;

  const entries = await vault.listMarkdown(args.folder);
  const allEntries = await vault.listMarkdown();
  const staleMs = Date.now() - staleDays * 24 * 3600 * 1000;

  // Single pass: collect inbound counts, outbound presence, broken links,
  // word counts, last-reviewed times, capitalised-phrase mentions.
  const inbound = new Map<string, number>();
  const outboundPresence = new Set<string>();
  const broken: LintWikiFinding[] = [];
  const stubs: LintWikiFinding[] = [];
  const stale: LintWikiFinding[] = [];
  const titleSet = new Set<string>();
  for (const e of allEntries) titleSet.add(foldName(stripMd(e.basename)));

  // Capitalised-phrase mentions across the whole vault. A phrase is 1-3
  // CapitalCase tokens (e.g. "Reinforcement Learning", "Attention Heads").
  // Stop-words: dropped when they appear at the start of a phrase.
  const conceptStopwords = new Set([
    "The",
    "A",
    "An",
    "This",
    "That",
    "These",
    "Those",
    "If",
    "When",
    "While",
    "But",
    "And",
    "Or"
  ]);
  const capPhraseRe = /\b((?:[A-Z][a-z][a-z]+(?:\s+[A-Z][a-z][a-z]+){0,2}))\b/g;
  const conceptMentions = new Map<string, Set<string>>(); // phrase → set of source paths

  for (const e of entries) {
    const { parsed, mtimeMs } = await vault.readNote(e.absPath, e.mtimeMs);

    // Outbound + broken pass.
    if (parsed.wikilinks.length > 0) outboundPresence.add(e.relPath);
    for (const link of parsed.wikilinks) {
      const m = findBestMatch(allEntries, link.target, e.relPath);
      if (m) {
        inbound.set(m.relPath, (inbound.get(m.relPath) ?? 0) + 1);
      } else if (broken.length < cap) {
        broken.push({
          kind: "broken-link",
          path: e.relPath,
          message: `[[${link.target}]] in ${e.relPath} doesn't resolve`,
          suggestion: "create the missing note, fix the link, or remove it",
          details: { target: link.target, raw: link.raw }
        });
      }
    }

    // Stub pass.
    const wordCount = parsed.body.trim() ? parsed.body.trim().split(/\s+/).length : 0;
    if (wordCount < stubThreshold && stubs.length < cap) {
      stubs.push({
        kind: "stub",
        path: e.relPath,
        message: `${e.relPath} is ${wordCount} words (threshold ${stubThreshold})`,
        suggestion: "develop, merge into a hub, or archive",
        details: { word_count: wordCount, mtime: new Date(mtimeMs).toISOString() }
      });
    }

    // Stale pass — frontmatter `last_reviewed` overrides mtime if present.
    // v3.11.0-rc.12 (rc.11-audit H-2) — read the key through `lookupFoldedKey` so a
    // case/NFC-variant property (`Last_Reviewed`, `LAST_REVIEWED`, an NFD-on-disk
    // accented key) resolves, matching Obsidian's case-insensitive property semantics
    // and the rc.10 H1 key-fold class (this was the 7th, unwired, key-lookup site).
    // Both spellings (`last_reviewed` / `last-reviewed`) are kept — they are distinct
    // keys under the fold (`_` vs `-` is a spelling difference, not case; rc.9 narrowing).
    // js-yaml@5 (rc.6) loads YAML timestamps as strings (not Date); the Date branch
    // below stays as a defensive fallback for a caller that hands us a real Date.
    const fmForReview = parsed.frontmatter ?? {};
    const lastReviewedRaw =
      lookupFoldedKey(fmForReview, "last_reviewed").value ?? lookupFoldedKey(fmForReview, "last-reviewed").value;
    let lastTouchedMs = mtimeMs;
    if (lastReviewedRaw instanceof Date) {
      const t = lastReviewedRaw.getTime();
      if (Number.isFinite(t)) lastTouchedMs = t;
    } else if (typeof lastReviewedRaw === "string") {
      const t = Date.parse(lastReviewedRaw);
      if (Number.isFinite(t)) lastTouchedMs = t;
    } else if (typeof lastReviewedRaw === "number" && Number.isFinite(lastReviewedRaw)) {
      lastTouchedMs = lastReviewedRaw;
    }
    if (lastTouchedMs < staleMs && stale.length < cap) {
      stale.push({
        kind: "stale",
        path: e.relPath,
        message: `${e.relPath} not touched since ${new Date(lastTouchedMs).toISOString().slice(0, 10)}`,
        suggestion: "review for accuracy or archive",
        details: {
          last_touched: new Date(lastTouchedMs).toISOString(),
          source: lastReviewedRaw !== undefined ? "frontmatter.last_reviewed" : "mtime"
        }
      });
    }

    // Concept-mention pass — capitalised phrases in the body that aren't
    // already a wikilink target. Cap at 30 unique phrases per source to
    // bound memory, but loose enough that real concepts in long notes don't
    // get truncated.
    const seenInThisNote = new Set<string>();
    for (const m of parsed.body.matchAll(capPhraseRe)) {
      const phrase = m[1];
      if (!phrase) continue;
      const firstWord = phrase.split(/\s+/)[0];
      if (firstWord !== undefined && conceptStopwords.has(firstWord)) continue;
      if (seenInThisNote.has(phrase)) continue;
      if (seenInThisNote.size >= 30) break;
      // Skip phrases that are already a vault note (basename match).
      if (titleSet.has(foldName(phrase))) continue;
      seenInThisNote.add(phrase);
      const set = conceptMentions.get(phrase) ?? new Set<string>();
      set.add(e.relPath);
      conceptMentions.set(phrase, set);
    }
  }

  // Orphan findings (no inbound AND no outbound).
  const orphans: LintWikiFinding[] = [];
  for (const e of entries) {
    if (orphans.length >= cap) break;
    if (!inbound.get(e.relPath) && !outboundPresence.has(e.relPath)) {
      orphans.push({
        kind: "orphan",
        path: e.relPath,
        message: `${e.relPath} has no inbound or outbound wikilinks`,
        suggestion: "link from a hub note, archive, or delete",
        details: { mtime: new Date(e.mtimeMs).toISOString() }
      });
    }
  }

  // Concept candidates — phrases mentioned by ≥ N distinct notes.
  const conceptCandidates: LintWikiFinding[] = [];
  const ranked = [...conceptMentions.entries()]
    .filter(([, sources]) => sources.size >= conceptMinMentions)
    .sort((a, b) => b[1].size - a[1].size);
  for (const [phrase, sources] of ranked) {
    if (conceptCandidates.length >= cap) break;
    conceptCandidates.push({
      kind: "concept-without-page",
      message: `"${phrase}" is mentioned by ${sources.size} notes but has no page of its own`,
      suggestion: `create a page \`${phrase}.md\` and refile the most-developed mentions into it`,
      details: { phrase, mention_count: sources.size, sources: [...sources].slice(0, 5) }
    });
  }

  return {
    scope: args.folder ?? "(whole vault)",
    scanned: entries.length,
    generated_at: new Date().toISOString(),
    summary: {
      orphans: orphans.length,
      broken_links: broken.length,
      stubs: stubs.length,
      stale: stale.length,
      concept_candidates: conceptCandidates.length
    },
    findings: {
      orphans,
      broken_links: broken,
      stubs,
      stale,
      concept_candidates: conceptCandidates
    }
  };
}

// ─── obsidian_open_questions (v1.5 — surface unresolved threads) ─────────────
// Karpathy and other ML PKM workflows use "Open question:" / "Q:" / "TODO?" /
// "??" lines as deferred-thinking markers. This tool returns every such line
// across the vault with source + context heading + age, sorted oldest-first.

/**
 * One open question / TODO marker surfaced by {@link getOpenQuestions}.
 *
 * `context_heading` is the nearest preceding heading (any level) — useful
 * for context-locating the question without reading the surrounding note.
 * `age_days` is computed from the note's mtime, so it surfaces questions
 * that have aged without being touched.
 */
export interface OpenQuestion {
  /** Trimmed text of the question (capture group of the matcher). */
  question: string;
  /** Vault-relative path of the source note. */
  source_path: string;
  /** `.md`-stripped basename for display. */
  source_title: string;
  /** Nearest preceding heading, or null if at top of file. */
  context_heading: string | null;
  /** 1-based line number where the question appears. */
  line: number;
  /** Rounded days since the source note was last modified. */
  age_days: number;
  /** ISO-8601 mtime of the source note. */
  mtime: string;
}

/**
 * Max length of a caller-supplied `obsidian_open_questions` pattern. A hard
 * cap is the first line of defense (paired with {@link isCatastrophicRegex})
 * against an unbounded user regex compiled into V8's backtracking engine.
 */
export const MAX_QUESTION_PATTERN_LEN = 200;

/**
 * Hard wall-clock budget (ms) for matching a CALLER-SUPPLIED
 * `obsidian_open_questions` pattern on a WORKER THREAD ({@link matchLinesBounded}).
 * Charged only while the regex worker runs; uncached note reads and the bounded
 * listing are not matching time. {@link isCatastrophicRegex} is a best-effort
 * static denylist (ReDoS detection is undecidable — a v3.10.0-rc.39 re-sweep
 * confirmed a residual tail of nested patterns it under-flags); this is the HARD
 * backstop. Because matching runs off the main thread, the event loop can NEVER
 * hang regardless of pattern, and a pattern that blows the budget is rejected
 * fail-closed. Generous enough that a legit linear pattern over a large vault
 * finishes well under it, while a catastrophic-backtracking pattern (effectively
 * unbounded) is killed. The budget is not reset per note.
 * @internal v3.10.0-rc.39 — the hard ReDoS sink-bound (closes the static-detector
 *   residual the rc.36 re-sweep surfaced).
 */
export const MAX_QUESTION_SCAN_MS = 5000;
/**
 * v4 CL-B1a — hard ceiling on WORKER STARTUP, kept separate from the matching
 * budget. Spawning a thread is not matching, and charging it to the ReDoS
 * budget rejected legitimate patterns on large vaults purely from per-batch
 * process overhead. A worker that never reaches `online` is an infrastructure
 * failure, not catastrophic backtracking, and says so.
 */
export const MAX_QUESTION_WORKER_SPAWN_MS = 10_000;

/**
 * Closed resource envelope for one {@link getOpenQuestions} execution.
 *
 * Every limit is charged before the corresponding source text, line, candidate,
 * worker batch, or result is retained. The optional execution override accepted
 * by {@link getOpenQuestions} may only NARROW these defaults, which gives tests a
 * small causal seam without letting programmatic callers weaken production
 * admission.
 */
export interface OpenQuestionAdmissionLimits {
  /** Maximum markdown notes admitted by the incremental vault walker. */
  maxNotes: number;
  /** Maximum directory entries inspected by the incremental vault walker. */
  maxVisitedEntries: number;
  /** Maximum UTF-8 bytes in one decoded note. */
  maxNoteUtf8Bytes: number;
  /** Maximum aggregate UTF-8 bytes across decoded notes. */
  maxTextUtf8Bytes: number;
  /** Maximum number of body lines inspected. */
  maxLines: number;
  /** Maximum UTF-8 bytes in one line sent to either matcher. */
  maxSingleLineUtf8Bytes: number;
  /** Maximum aggregate UTF-8 bytes across inspected body lines. */
  maxLineUtf8Bytes: number;
  /** Maximum number of non-fenced, non-heading candidate lines. */
  maxCandidates: number;
  /** Maximum aggregate UTF-8 bytes retained/processed as candidate metadata. */
  maxCandidateUtf8Bytes: number;
  /** Maximum candidate lines cloned into one regex worker. */
  maxWorkerBatchCandidates: number;
  /** Maximum aggregate line bytes cloned into one regex worker. */
  maxWorkerBatchUtf8Bytes: number;
  /** Maximum serialized UTF-8 bytes retained in the exact top-K result heap. */
  maxResultUtf8Bytes: number;
  /**
   * Maximum aggregate wall time, across the whole request, spent on regex-worker
   * overhead — thread startup and teardown — as opposed to matching.
   *
   * v4 AUD-1. Charging that overhead to the ReDoS budget was wrong (it rejected
   * legitimate patterns on large vaults for a reason that had nothing to do with
   * the pattern), but simply not charging it left the request with NO aggregate
   * ceiling at all: the per-worker startup bound is per worker, and a vault with
   * many batches multiplies it. This is the aggregate the matching budget stopped
   * being.
   */
  maxWorkerOverheadMs: number;
}

/**
 * Production resource envelope for {@link getOpenQuestions}.
 *
 * The vault walk itself stops before materializing more than 50k notes; all
 * later dimensions are independently bounded so many tiny lines, a few huge
 * lines, repeated heading metadata, regex-worker cloning, and the response heap
 * cannot substitute for one another.
 */
export const DEFAULT_OPEN_QUESTION_ADMISSION_LIMITS: Readonly<OpenQuestionAdmissionLimits> = Object.freeze({
  maxNotes: 50_000,
  maxVisitedEntries: 200_000,
  maxNoteUtf8Bytes: 32 * 1024 * 1024,
  maxTextUtf8Bytes: 256 * 1024 * 1024,
  maxLines: 2_000_000,
  maxSingleLineUtf8Bytes: 1024 * 1024,
  maxLineUtf8Bytes: 256 * 1024 * 1024,
  maxCandidates: 1_000_000,
  maxCandidateUtf8Bytes: 256 * 1024 * 1024,
  maxWorkerBatchCandidates: 1024,
  maxWorkerBatchUtf8Bytes: 2 * 1024 * 1024,
  maxResultUtf8Bytes: 8 * 1024 * 1024,
  maxWorkerOverheadMs: 30_000
});

/**
 * Internal execution seams for {@link getOpenQuestions}.
 *
 * MCP callers cannot provide this object (the registered input schema is
 * strict). Tests use it to shrink admission limits and observe worker batches
 * without allocating production-sized fixtures or starting native workloads.
 */
export interface OpenQuestionExecutionOptions {
  /** Optional limits; every supplied value must be no larger than production. */
  limits?: Partial<OpenQuestionAdmissionLimits>;
  /** Optional batch matcher used by bounded unit tests. */
  matchBatch?: (
    pattern: string,
    lines: readonly string[],
    budgetMs: number,
    onMatchingMs?: (ms: number) => void
  ) => Promise<{ idx: number; q: string }[]>;
}

/**
 * Read the regex quantifier (if any) starting at `pos` in `src`. Returns
 * whether it is "unbounded/amplifying" — `*`, `+`, an open-ended `{n,}`, or
 * a brace whose max repetition exceeds {@link REPEAT_AMPLIFY_THRESHOLD} — and
 * how many source chars it spans (so the scanner can skip them). A trailing
 * lazy `?` is folded into the span. Non-quantifier positions return length 0.
 *
 * @internal exported only for unit tests of {@link isCatastrophicRegex}.
 */
const REPEAT_AMPLIFY_THRESHOLD = 10;
export function readUnboundedQuantifier(src: string, pos: number): { unbounded: boolean; length: number } {
  const c = src[pos];
  if (c === "*" || c === "+") {
    const next = src[pos + 1];
    const extra = next === "?" || next === "+" ? 1 : 0; // lazy/possessive marker
    return { unbounded: true, length: 1 + extra };
  }
  if (c === "{") {
    const close = src.indexOf("}", pos);
    if (close === -1) return { unbounded: false, length: 0 }; // literal `{`
    const body = src.slice(pos + 1, close);
    const m = /^(\d*)(,(\d*))?$/.exec(body);
    // Reject non-quantifier braces (e.g. `{}`, `{a}`) — treat as literals.
    if (!m || (m[1] === "" && m[2] === undefined)) return { unbounded: false, length: 0 };
    const lower = m[1] === "" ? 0 : Number(m[1]);
    const hasComma = m[2] !== undefined;
    const upper = m[3];
    const maxRep = !hasComma ? lower : upper === "" || upper === undefined ? Number.POSITIVE_INFINITY : Number(upper);
    const next = src[close + 1];
    const extra = next === "?" || next === "+" ? 1 : 0;
    return { unbounded: maxRep > REPEAT_AMPLIFY_THRESHOLD, length: close - pos + 1 + extra };
  }
  return { unbounded: false, length: 0 };
}

/**
 * Split a regex `body` on its TOP-LEVEL `|` alternations — a `|` inside a
 * nested group `(...)`, a char-class `[...]`, or escaped (`\|`) does not split.
 * @internal helper for {@link isCatastrophicRegex}.
 */
function splitTopLevelAlternation(body: string): string[] {
  const branches: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "(") {
      depth++;
      continue;
    }
    if (c === ")") {
      if (depth > 0) depth--;
      continue;
    }
    if (c === "|" && depth === 0) {
      branches.push(body.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(body.slice(start));
  return branches;
}

const foldMatcherCache = new Map<string, RegExp>();
/**
 * One anchored, case-insensitive matcher for a single leading char, built from
 * `\uXXXX` escapes so no char can change the meaning of the wrapper. Cached: the
 * same few chars come back in every alternation.
 * @internal M4-03 helper for {@link charsFoldTogether}.
 */
function foldMatcher(ch: string): RegExp {
  let re = foldMatcherCache.get(ch);
  if (re === undefined) {
    let source = "";
    for (let i = 0; i < ch.length; i++) source += `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
    re = new RegExp(`^(?:${source})$`, "i");
    if (foldMatcherCache.size >= 512) foldMatcherCache.clear();
    foldMatcherCache.set(ch, re);
  }
  return re;
}

/**
 * True if two leading chars of two alternation branches must be treated as
 * matching the SAME text, which makes the branches ambiguous under an unbounded
 * quantifier. `obsidian_open_questions` compiles the pattern case-INSENSITIVELY
 * (`new RegExp(pattern, "i")`, no `u` flag), so the first term is the sink's own
 * decision: the engine is asked whether `^(?:a)$` with the `i` flag matches `b`.
 * A hand-rolled fold is not kept: `toLowerCase` left `ς`/`σ` and `ͅ`/`ι` apart,
 * and a port of the spec's `Canonicalize` (the FULL uppercase mapping, kept only
 * when it is one code unit) is still a second implementation of the engine's
 * rule — asking the engine is what keeps the two from diverging. The second term
 * is the previous `toLowerCase` fold, kept as a FLOOR so the guard never accepts
 * a pattern it refused before: its false positives (`\u212B`/`å`, `\u212A`/`k`,
 * `ẞ`/`ß` — joined by `toLowerCase`, apart for the sink) stay refused.
 * `tests/redos-guard.test.ts` writes out the engine's answer for every audited
 * pair.
 * @internal v3.9.0-rc.24 — rc.21 compared case-sensitively, missing `(a|A)+`.
 * M4-03 — `toLowerCase` disagreed with the sink; the engine now decides.
 */
function charsFoldTogether(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase() || foldMatcher(a).test(b);
}

/**
 * Decode a regex escape whose body starts at `src[pos]` (the char AFTER the
 * backslash) to the single character it matches plus the number of source chars
 * the body consumes. `char` is `null` if the escape is not a resolvable
 * single-char escape (caller then treats it as a broad/ANY leading atom — the
 * safe over-flag direction). Handles `\\xHH`, `\\uHHHH`, `\\u{H+}`, the control escapes,
 * and punctuation/metacharacter escapes; leaves octal / backrefs / class
 * shorthands unresolved (`char: null`). `length` is the body length even when
 * `char` is null (1 for a single unknown char) so callers can still advance.
 *
 * Returning `length` makes this the SINGLE source of truth for escape spans:
 * `leadingAtomSet` and `branchIsNullable` both locate the atom end
 * through this function rather than re-parsing (a re-parse would risk diverging —
 * the exact recursion class CLAUDE.md tracks).
 *
 * @internal exported only for unit tests. v3.9.0-rc.24 — rc.21 returned the raw
 * byte after the backslash (`"x"` for `\\x61`), so `(\\x61|a)+` slipped the guard.
 * v3.9.0-rc.25 — also returns `length` (was `string | null`).
 */
export function decodeEscapedChar(src: string, pos: number): { char: string | null; length: number } {
  const e = src[pos];
  if (e === undefined) return { char: null, length: 0 };
  if (e === "x") {
    const h = src.slice(pos + 1, pos + 3);
    return /^[0-9a-fA-F]{2}$/.test(h)
      ? { char: String.fromCharCode(Number.parseInt(h, 16)), length: 3 }
      : { char: null, length: 1 };
  }
  if (e === "u") {
    if (src[pos + 1] === "{") {
      const end = src.indexOf("}", pos + 2);
      const h = end === -1 ? "" : src.slice(pos + 2, end);
      return /^[0-9a-fA-F]{1,6}$/.test(h)
        ? { char: String.fromCodePoint(Number.parseInt(h, 16)), length: end - pos + 1 }
        : { char: null, length: 1 };
    }
    const h = src.slice(pos + 1, pos + 5);
    return /^[0-9a-fA-F]{4}$/.test(h)
      ? { char: String.fromCharCode(Number.parseInt(h, 16)), length: 5 }
      : { char: null, length: 1 };
  }
  if (e === "t") return { char: "\t", length: 1 };
  if (e === "n") return { char: "\n", length: 1 };
  if (e === "r") return { char: "\r", length: 1 };
  if (e === "f") return { char: "\f", length: 1 };
  if (e === "v") return { char: "\v", length: 1 };
  if (e === "0" && !/[0-9]/.test(src[pos + 1] ?? "")) return { char: "\0", length: 1 };
  if (/[.*+?()[\]{}|^$/\\-]/.test(e)) return { char: e, length: 1 };
  return { char: null, length: 1 };
}

/**
 * Read a quantifier at `src[pos]` for nullability analysis. Unlike
 * {@link readUnboundedQuantifier} (which asks "is it amplifying?"), this asks
 * "does it permit ZERO repetitions?" — `?`, `*`, `{0,...}`, `{,...}`, `{0}` allow
 * zero; `+`, `{1,...}`, `{2}` do not. Returns whether a quantifier is present at
 * all, whether it allows zero, and the source span (incl. a trailing lazy/possessive
 * marker) so the caller can advance past it.
 * @internal helper for {@link leadingAtomToken} and {@link branchIsNullable}.
 */
function quantifierMinZero(src: string, pos: number): { isQuantifier: boolean; allowsZero: boolean; length: number } {
  const c = src[pos];
  if (c === "*" || c === "?") {
    const next = src[pos + 1];
    const extra = next === "?" || next === "+" ? 1 : 0;
    return { isQuantifier: true, allowsZero: true, length: 1 + extra };
  }
  if (c === "+") {
    const next = src[pos + 1];
    const extra = next === "?" || next === "+" ? 1 : 0;
    return { isQuantifier: true, allowsZero: false, length: 1 + extra };
  }
  if (c === "{") {
    const close = src.indexOf("}", pos);
    if (close === -1) return { isQuantifier: false, allowsZero: false, length: 0 };
    const body = src.slice(pos + 1, close);
    const m = /^(\d*)(,(\d*))?$/.exec(body);
    if (!m || (m[1] === "" && m[2] === undefined)) return { isQuantifier: false, allowsZero: false, length: 0 };
    const lower = m[1] === "" ? 0 : Number(m[1]);
    const next = src[close + 1];
    const extra = next === "?" || next === "+" ? 1 : 0;
    return { isQuantifier: true, allowsZero: lower === 0, length: close - pos + 1 + extra };
  }
  return { isQuantifier: false, allowsZero: false, length: 0 };
}

/**
 * Index just past the char-class `[...]` that starts at `src[start]` (`[`).
 * Honors an initial `]` (literal as first class member) and `\\]` escapes.
 * @internal helper for {@link branchIsNullable}.
 */
function classEnd(src: string, start: number): number {
  let j = start + 1;
  if (src[j] === "^") j++;
  if (src[j] === "]") j++; // leading `]` is a literal member, not the close
  while (j < src.length && src[j] !== "]") {
    if (src[j] === "\\") j++;
    j++;
  }
  return j + 1; // past the closing `]` (or past end if unterminated)
}

/**
 * Index just past the group `(...)` that starts at `src[start]` (`(`), matching
 * nested groups and skipping `[...]` / escapes.
 * @internal helper for {@link branchIsNullable}.
 */
function groupEnd(src: string, start: number): number {
  let depth = 1;
  let inCls = false;
  let j = start + 1;
  while (j < src.length && depth > 0) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (inCls) {
      if (c === "]") inCls = false;
      j++;
      continue;
    }
    if (c === "[") inCls = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    j++;
  }
  return j; // past the matching `)` (or end if unterminated)
}

/**
 * True if a single alternation `branch` can match the EMPTY string — every atom
 * is either zero-width (`^`/`$`) or made optional by a min-0 quantifier
 * (`?`/`*`/`{0,...}`), OR is a nested group whose own body is nullable. A nullable
 * body under an unbounded quantifier is the classic `(a?)+` / `(\\s*)*` ReDoS
 * (each repetition can consume nothing → exponential partitioning), which the
 * alternation-overlap analysis alone misses when there is only one branch.
 * Sound over-approximation: when an atom's status is uncertain it is treated as
 * MANDATORY (returns false early), so this never falsely calls a branch nullable.
 * @internal v3.9.0-rc.25 — closes the `(a?){25}` Shape-B bypass.
 */
function branchIsNullable(branch: string): boolean {
  let i = 0;
  while (i < branch.length) {
    const c = branch[i];
    if (c === undefined) break;
    if (c === "^" || c === "$") {
      i++;
      continue; // zero-width anchor — does not make the branch non-nullable
    }
    let atomEnd: number;
    let atomNullableBySelf = false;
    if (c === "\\") {
      const d = decodeEscapedChar(branch, i + 1);
      atomEnd = i + 1 + (d.length || 1); // a class shorthand (\d) decodes to null,length 1 → mandatory single char
    } else if (c === "[") {
      atomEnd = classEnd(branch, i);
    } else if (c === "(") {
      atomEnd = groupEnd(branch, i);
      let bs = i + 1;
      if (branch[bs] === "?") {
        const c2 = branch[bs + 1];
        if (c2 === ":" || c2 === "=" || c2 === "!") bs += 2;
        else if (c2 === "<") {
          const c3 = branch[bs + 2];
          if (c3 === "=" || c3 === "!") bs += 3;
          else {
            const gt = branch.indexOf(">", bs);
            bs = gt === -1 ? bs + 2 : gt + 1;
          }
        } else bs += 1;
      }
      const inner = branch.slice(bs, atomEnd - 1); // body between ( … )
      atomNullableBySelf = splitTopLevelAlternation(inner).some(branchIsNullable);
    } else {
      atomEnd = i + 1; // single-char atom (literal or `.`)
    }
    const qz = quantifierMinZero(branch, atomEnd);
    const skippable = atomNullableBySelf || (qz.isQuantifier && qz.allowsZero);
    if (!skippable) return false; // a mandatory atom → the branch cannot match empty
    i = atomEnd + qz.length;
  }
  return true; // every atom was skippable (or the branch is empty) → nullable
}

/**
 * Discriminated leading-atom analysis of an alternation branch:
 *  - `{ kind: "nullable" }` — the branch can match empty (every atom optional);
 *  - `{ kind: "any" }` — the leading set is broad/unknown (`.`, a `[class]`, a
 *    class shorthand, a nested group, or an unresolved escape can start it);
 *  - `{ kind: "set", chars }` — the exact chars the branch can START with
 *    (unfolded: whether two of them match the same text is {@link charsFoldTogether}'s
 *    question, not a key lookup).
 *
 * Returning a SET (not a single token) keeps the ambiguity check PRECISE when a
 * branch has an OPTIONAL leading atom: `a?b` can start with `a` OR `b`, so its
 * set is `{a,b}`. The single-token approximation (rc.21–rc.24) either dropped
 * the `b` (UNDER-flag → the C-1 ReDoS `(a?b|b)+`) or collapsed to ANY (OVER-flag
 * → disjoint alternations like `(a?b|c)+` falsely rejected). Still a sound
 * OVER-approximation: every atom it cannot read as one char (`.`, a class, a
 * group, a class shorthand, an unresolved or `\u{…}` escape) widens to ANY, so
 * it never under-flags.
 * @internal v3.9.0-rc.25 — replaces the single-token `leadingAtomToken`.
 */
type LeadingSet = { kind: "nullable" } | { kind: "any" } | { kind: "set"; chars: Set<string> };
function leadingAtomSet(branch: string): LeadingSet {
  const chars = new Set<string>();
  let i = 0;
  while (i < branch.length) {
    const c = branch[i];
    if (c === undefined) break;
    if (c === "^" || c === "$") {
      i++;
      continue; // zero-width anchor — look past it
    }
    if (c === "." || c === "[" || c === "(") return { kind: "any" }; // broad first atom
    if (c === "\\") {
      const n = branch[i + 1];
      if (n === undefined) return { kind: "any" };
      if (/[dDwWsSbBpP]/.test(n)) return { kind: "any" }; // class shorthand → broad
      if (n === "u" && branch[i + 2] === "{") return { kind: "any" }; // `\u{…}` is not one code unit for the sink
      const { char: decoded, length } = decodeEscapedChar(branch, i + 1);
      if (decoded === null) return { kind: "any" }; // unresolved escape → conservative ANY
      chars.add(decoded);
      const qz = quantifierMinZero(branch, i + 1 + length);
      if (qz.isQuantifier && qz.allowsZero) {
        i = i + 1 + length + qz.length; // optional → the NEXT atom can also lead
        continue;
      }
      return { kind: "set", chars }; // mandatory escaped atom → set complete
    }
    chars.add(c);
    const qz = quantifierMinZero(branch, i + 1);
    if (qz.isQuantifier && qz.allowsZero) {
      i = i + 1 + qz.length; // optional literal → include the next atom too
      continue;
    }
    return { kind: "set", chars }; // mandatory literal → set complete
  }
  return { kind: "nullable" }; // ran off the end → every atom optional → nullable
}

/**
 * True if an alternation `body` is AMBIGUOUS under repetition — two of its
 * top-level branches' leading sets intersect, a branch is broad (ANY), or a
 * branch is nullable. `(a|a)`, `(a|ab)`, `(.|a)`, `(a|)`, `(a?b|b)` are ambiguous
 * (→ catastrophic under `+`/`*`); `(a|b|c)`, `(cat|dog)`, `(a?b|c)` are NOT
 * (disjoint leading sets → linear). Built on {@link leadingAtomSet} (a sound
 * over-approximation: every atom it cannot read as one char widens to ANY) and
 * on {@link charsFoldTogether} (the engine's own `/i` decision, with the
 * previous fold as a floor), so it may over-flag a shared-first-char-but-divergent
 * group (`(cat|car)`) but never under-flags a real overlap.
 * @internal exported only for unit tests of {@link isCatastrophicRegex}.
 */
export function alternationBodyAmbiguous(body: string): boolean {
  const branches = splitTopLevelAlternation(body);
  if (branches.length < 2) return false; // no alternation
  const leads = branches.map(leadingAtomSet);
  if (leads.some((l) => l.kind === "nullable")) return true; // nullable branch under + loops ambiguously
  if (leads.some((l) => l.kind === "any")) return true; // a broad branch overlaps any other
  for (let a = 0; a < leads.length; a++) {
    for (let b = a + 1; b < leads.length; b++) {
      const sa = leads[a];
      const sb = leads[b];
      if (sa?.kind === "set" && sb?.kind === "set") {
        for (const ca of sa.chars) {
          for (const cb of sb.chars) if (charsFoldTogether(ca, cb)) return true; // leading sets intersect
        }
      }
    }
  }
  return false;
}

/**
 * True if `body` contains a VARIABLE-LENGTH quantifier anywhere outside a char
 * class — `?`, `*`, `+`, `{m,}`, or `{m,n}` with `m !== n`. A fixed `{n}` and a
 * literal/escaped `?*+{` do not count. A variable-length body under an UNBOUNDED
 * outer quantifier (`(a{2,5})+`, `(\\w[ba]{0,3})+`, `(a[ab]?)+`) backtracks
 * super-linearly: consecutive repetitions can partition a long run many ways.
 * `readUnboundedQuantifier`'s amplify-threshold treats bounded ranges like
 * `{2,5}` as "not unbounded", so this is the term that closes that whole class
 * (found by the rc.25 fuzz harness). Sound but conservative — it OVER-flags an
 * anchored-separator body like `(\\w+\\s)+` (safe in practice). Per this guard's
 * documented stance, a rare false positive beats a hung event loop.
 * @internal v3.9.0-rc.25 helper for {@link isCatastrophicRegex}.
 */
function bodyHasVariableQuantifier(body: string): boolean {
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") {
      i++;
      continue; // escaped → literal
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue; // quantifier chars are literal inside a class
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "?" || c === "*" || c === "+") return true;
    if (c === "{") {
      const close = body.indexOf("}", i);
      if (close === -1) continue; // literal `{`
      const m = /^(\d*)(,(\d*))?$/.exec(body.slice(i + 1, close));
      if (!m || (m[1] === "" && m[2] === undefined)) continue; // not a quantifier brace
      const lower = m[1] === "" ? 0 : Number(m[1]);
      const hasComma = m[2] !== undefined;
      const upper = m[3];
      const max = !hasComma ? lower : upper === "" || upper === undefined ? Number.POSITIVE_INFINITY : Number(upper);
      if (max !== lower) return true; // variable range ({m,n} m≠n, or {m,})
      i = close; // fixed {n} — skip past it
    }
  }
  return false;
}

// v3.10.0-rc.36 — atom overlap is decided by ACTUAL single-char regex membership
// (delegated to V8) instead of a hand-maintained class truth table — which would
// be its own under-flag bug surface, the recursion CLAUDE.md tracks. The sink
// compiles WITHOUT the `u` flag, so an atom matches one UTF-16 code unit at a
// time and this string is the complete universe an overlap can live in.
// M4-02 — the rc.36 probe alphabet decided membership for 33 chars only, so an
// overlap on any other char (`q*q*$`, `ж*ж*$`) went unseen.
let allCodeUnitsCache: string | undefined;
function allCodeUnits(): string {
  if (allCodeUnitsCache === undefined) {
    let units = "";
    for (let code = 0; code <= 0xffff; code++) units += String.fromCharCode(code);
    allCodeUnitsCache = units;
  }
  return allCodeUnitsCache;
}

/**
 * True for an atom whose overlap with a neighbour cannot be decided by matching
 * it in isolation: a zero-width assertion (`\b`, `\B` — it depends on the chars
 * around it), a numbered backreference (`\1`…`\9` — in isolation it is an octal
 * escape, inside its own pattern it repeats a group) and a `\u{…}` escape
 * (without the `u` flag the sink does not read it as one code unit: Annex B
 * makes the `u` an identity escape and the braces literal text or a malformed
 * quantifier). A named backreference `\k<name>` never arrives here as one
 * quantified atom — the splitter puts the quantifier on the closing `>`.
 * @internal M4-02 helper for {@link atomsOverlap}.
 */
function isUndecidableAtom(atom: string): boolean {
  if (atom[0] !== "\\") return false;
  const second = atom[1];
  if (second === "b" || second === "B") return true;
  if (second !== undefined && second >= "1" && second <= "9") return true;
  return second === "u" && atom[2] === "{";
}

/**
 * True if two adjacent atoms can match a COMMON single character — so unbounded
 * quantifiers over them can split a shared run ambiguously. Decided by V8 over
 * the COMPLETE single-code-unit universe: one case-insensitive regex requires
 * atom `a` to match at a position (lookahead) and atom `b` to match at the SAME
 * position, and the engine scans {@link allCodeUnits} for one. No probe alphabet
 * can miss a char and no hand truth table can drift — literals, `.`, char-classes
 * and shorthands are all answered by the engine itself (`\w`⊃`\d` overlap,
 * `\w`∩`\s`=∅). Groups widen to `"broad"` (over-flag), as does an atom that
 * cannot be compiled in isolation and an atom {@link isUndecidableAtom} names.
 * @internal v3.10.0-rc.36 helper for {@link frameAdjacentOverlap}.
 * M4-02 — the fixed 33-char probe alphabet missed every overlap outside it.
 */
function atomsOverlap(a: string, b: string): boolean {
  if (a === "" || a[0] === "(" || b === "" || b[0] === "(") return true; // group → conservative overlap
  if (isUndecidableAtom(a) || isUndecidableAtom(b)) return true; // not decidable from the atom alone → conservative
  let re: RegExp;
  try {
    re = new RegExp(`(?=(?:${a}))(?:${b})`, "gi");
  } catch {
    return true; // unparseable in isolation → conservative
  }
  return re.test(allCodeUnits());
}

/**
 * Index just past one atom starting at `src[start]` — an escape (`\\x`), a
 * char-class (`[...]`), a group (`(...)`), or a single char. Quantifier chars are
 * NOT consumed (the caller reads them separately).
 * @internal v3.10.0-rc.36 helper for {@link frameAdjacentOverlap} / {@link tailIsBenign}.
 */
function atomEndAt(src: string, start: number): number {
  const c = src[start];
  if (c === "\\") {
    const d = decodeEscapedChar(src, start + 1);
    return start + 1 + (d.length || 1);
  }
  if (c === "[") return classEnd(src, start);
  if (c === "(") return groupEnd(src, start);
  return start + 1;
}

/**
 * True if the atom at `src[start]` is a UNIVERSAL ABSORBER — `.` followed by an
 * unbounded quantifier (`.+`, `.*`, `.{n,}`), optionally wrapped in ONE group
 * layer that holds NOTHING else (`(.+)`, `(?:.*)`, `(?<name>.+)`). A `.`-greedy
 * run matches ANY trailing chars, so it consumes whatever a preceding
 * adjacent-quantifier run could have matched and reaches the end of the line
 * without forcing exponential redistribution — this is
 * exactly why the default `…\\s*[:\\-]?\\s*(.+)$` pattern is SAFE (~0.1ms) while
 * `…\\s*\\s*$` is NOT (~12s).
 * A group that continues past the absorber (`(.+x)`) or a lookaround (`(?=.+)`)
 * does NOT absorb: its own continuation can still fail, or it consumes nothing.
 * @internal v3.10.0-rc.36 helper for {@link tailIsBenign}.
 * M4-04 — a group holding only the absorber was not required.
 */
function isUniversalAbsorber(src: string, start: number): boolean {
  if (src[start] === ".") return readUnboundedQuantifier(src, start + 1).unbounded;
  if (src[start] !== "(") return false;
  let body = start + 1; // first char of the group body
  if (src[body] === "?") {
    // group prefix: non-capturing, named capture, or lookaround
    if (src[body + 1] === ":") body += 2;
    else if (src[body + 1] === "<" && src[body + 2] !== "=" && src[body + 2] !== "!") {
      const close = src.indexOf(">", body);
      if (close === -1) return false;
      body = close + 1; // named capture
    } else return false; // lookaround — zero-width, absorbs nothing
  }
  if (src[body] !== ".") return false;
  const q = readUnboundedQuantifier(src, body + 1);
  return q.unbounded && src[body + 1 + q.length] === ")"; // the group holds ONLY the absorber
}

/**
 * True for a NEGATIVE lookaround group — `(?!…)` or `(?<!…)`. Its body may be
 * nullable, which {@link branchIsNullable} reads as "can match empty", but the
 * assertion itself can always fail, so a tail that contains one is never benign.
 * @internal M4-04 helper for {@link tailIsBenign}.
 */
function isNegativeLookaround(atom: string): boolean {
  return atom.startsWith("(?!") || atom.startsWith("(?<!");
}

/**
 * True if the continuation of `branch` at `i` (everything AFTER an adjacent
 * overlapping-quantifier run) cannot force catastrophic backtracking — the run is
 * NEUTRALIZED. Walking from `i`: a `.`-greedy {@link isUniversalAbsorber} is
 * BENIGN only when NOTHING after it can fail — the tool matches line by line and
 * splits on every line terminator it recognises, so the absorber reaches the end
 * of the line and the end anchor `$` cannot fail; only min-zero / nullable atoms
 * may follow it. Everywhere else an anchor (`$` before an absorber, `^`, `\b`,
 * `\B` at any point — `^` matches at position 0 only, which a run or an absorber
 * has already left) or any mandatory non-absorbing atom is a FAILING continuation
 * (NOT benign): `\w*\w*.+b$` redistributes the run across every split when the
 * trailing `b` cannot match. Min-zero / nullable atoms are transparent. This is
 * the ONE precision the detector keeps (so the shipped default +
 * `…\\s*X?\\s*(.+)$` user patterns aren't rejected); everywhere else it
 * over-flags. Errs toward NOT-benign when uncertain.
 * @internal v3.10.0-rc.36 helper for {@link frameAdjacentOverlap}.
 * M4-04 — returned `true` at the FIRST absorber without reading the rest of the tail.
 */
function tailIsBenign(branch: string, i: number): boolean {
  let absorbed = false;
  while (i < branch.length) {
    const c = branch[i];
    if (c === undefined) break;
    if (c === "^") return false; // only position 0 — the run (or the absorber) has left it
    if (c === "$") {
      if (!absorbed) return false; // failing end anchor
      i++; // the absorber already reached the end of the line → `$` cannot fail
      continue;
    }
    if (c === "\\" && (branch[i + 1] === "b" || branch[i + 1] === "B")) return false; // word-boundary anchor
    const atomEnd = atomEndAt(branch, i);
    const atomStr = branch.slice(i, atomEnd);
    const qz = quantifierMinZero(branch, atomEnd);
    const next = atomEnd + (qz.isQuantifier ? qz.length : 0);
    if (isUniversalAbsorber(branch, i)) {
      absorbed = true; // `.+`/`.*` swallows the rest of the line — keep reading what follows it
      i = next;
      continue;
    }
    if (isNegativeLookaround(atomStr)) return false; // `(?!…)` / `(?<!…)` can always fail
    if ((qz.isQuantifier && qz.allowsZero) || branchIsNullable(atomStr)) {
      i = next;
      continue; // optional / nullable atom → transparent
    }
    return false; // a mandatory, non-absorbing atom can fail after the run → catastrophic
  }
  return true; // reached the end with no failing anchor → greedy match succeeds
}

/**
 * v3.10.0-rc.36 — closes the 4th ReDoS recurrence (the top-level adjacency
 * bypass). True if a top-level concatenation branch of `body` contains TWO
 * ADJACENT atoms, each repeated by an UNBOUNDED quantifier, whose match sets
 * OVERLAP — the catastrophic `a*a*$` / `\\w*\\w*…$` / `(a)*(a)*$` shape (V8
 * redistributes a long shared run across the quantifiers super-linearly when the
 * continuation can fail; measured ~16s at 45 chars for `\\w*` ×8 + `$`, and ~1s at
 * 2000 chars for `a*a*$`). rc.21–rc.25 only evaluated the catastrophe verdict when
 * a QUANTIFIED GROUP closed (on `)`), so a BARE top-level sequence — frame 0 is
 * never popped — slipped entirely.
 *
 * Adjacency: zero-width anchors and min-zero (optional / nullable) atoms are
 * TRANSPARENT (the optional can vanish, keeping the two unbounded atoms adjacent —
 * `a*x?a*` is caught); a MANDATORY non-repeated atom BREAKS the run. Overlap is
 * decided by {@link atomsOverlap} (the engine scans every code unit, so `\\d*\\s*` /
 * `[#.]+\\s+` stay accepted — disjoint — while `\\w*\\d*` and `q*q*` are caught).
 *
 * `exemptByAbsorber`: at the TOP level the whole tail is visible, so a run
 * neutralized by a `.`-greedy absorber ({@link tailIsBenign}) is accepted — this
 * keeps the shipped default `…\\s*[:\\-]?\\s*(.+)$` safe. Inside a GROUP body the
 * external continuation is NOT visible, so pass `false` (over-flag: any in-group
 * adjacent overlap is treated as catastrophic — catches `(\\w*\\w*)x`).
 * @internal v3.10.0-rc.36 helper for {@link isCatastrophicRegex}.
 */
function frameAdjacentOverlap(body: string, exemptByAbsorber: boolean): boolean {
  for (const branch of splitTopLevelAlternation(body)) {
    let prevAtom: string | null = null; // the last unbounded atom (unit) while the run is unbroken
    let i = 0;
    while (i < branch.length) {
      const c = branch[i];
      if (c === undefined) break;
      if (c === "^" || c === "$") {
        i++;
        continue; // zero-width anchor — transparent, keeps the run
      }
      const atomEnd = atomEndAt(branch, i);
      const atomStr = branch.slice(i, atomEnd);
      const uq = readUnboundedQuantifier(branch, atomEnd);
      const qz = quantifierMinZero(branch, atomEnd);
      if (uq.unbounded) {
        if (prevAtom !== null && atomsOverlap(prevAtom, atomStr)) {
          if (!exemptByAbsorber || !tailIsBenign(branch, atomEnd + qz.length)) return true;
          prevAtom = null; // a `.`-greedy absorber neutralized this run; restart counting after it
        } else {
          prevAtom = atomStr;
        }
      } else if (!((qz.isQuantifier && qz.allowsZero) || branchIsNullable(atomStr))) {
        prevAtom = null; // a mandatory, non-repeated atom breaks the adjacency run
      }
      i = atomEnd + (qz.isQuantifier ? qz.length : 0);
    }
  }
  return false;
}

/**
 * Conservative, dependency-free guard against catastrophic-backtracking
 * (ReDoS) in a caller-supplied regex. V8's Irregexp engine backtracks, so
 * `(a+)+$`, `(.*)*`, or `(.*a){20}` can freeze the event loop for seconds on
 * a single long line. `obsidian_open_questions` runs the caller's `pattern`
 * against every line of every note, so an unvalidated regex is a remote DoS
 * on a bearer-authenticated `serve-http` (the tool is always registered).
 *
 * Catches five catastrophic shapes — each is an unbounded-quantified group
 * (`(...)+`, `(...)*`, `(...){n,}`, `(...){0,BIG}`) whose body is "dangerous":
 *  1. **Star height ≥ 2** — the body ALSO contains an unbounded quantifier
 *     (`(a+)+`, `(.*)*`).
 *  2. **Ambiguous alternation** (v3.9.0-rc.21/rc.24/rc.25) — the body's top-level
 *     branches' LEADING SETS intersect, so the backtracker can split one
 *     repetition many ways: `(a|a)+`, `(a|ab)*`, `(.|a)+`, `(a|A)+` (`/i`),
 *     `(\\x61|a)+` (escape alias), `(a?b|b)+` (optional leading atom). Decided by
 *     `alternationBodyAmbiguous` over `leadingAtomSet` (a sound
 *     over-approximation), so a DISJOINT alternation (`(a|b|c)+`, `(cat|dog)+`,
 *     `(a?b|c)+`) stays accepted and a NON-quantified alternation (`(?:a|b)\s*`,
 *     the default pattern's shape) is never flagged. Whether two branches' leading
 *     chars match the same text is decided by the engine itself (with the previous
 *     `toLowerCase` fold kept as a floor), so `(a|A)+` and `(ς|σ)+` are ambiguous
 *     while `(ſ|S)+` (apart without the `u` flag) stays accepted.
 *  3. **Nullable body** (v3.9.0-rc.25) — the body can match empty (`(a?)+`,
 *     `(\\s*)*`, `()+`), so each repetition can consume nothing.
 *  4. **Variable-length body** (v3.9.0-rc.25) — the body contains a
 *     variable-length quantifier (`(a{2,5})+`, `(\\w[ba]{0,3})+`, `(a[ab]?)+`);
 *     consecutive repetitions partition a long run exponentially. Gated on the
 *     OUTER quantifier being unbounded, so a BOUNDED outer (`(.+){2,5}`, ≤5 reps
 *     → polynomial) stays accepted.
 *  5. **Adjacent overlapping quantifiers** (v3.10.0-rc.36) — two ADJACENT atoms,
 *     each unbounded-quantified, whose match sets overlap, at ANY frame INCLUDING
 *     the TOP level: `a*a*$`, `\\w*\\w*$`, `(a)*(a)*$`. rc.21–rc.25 only evaluated
 *     the verdict when a QUANTIFIED GROUP closed, so a BARE top-level sequence
 *     (frame 0 is never popped) slipped — the rc.36 CRITICAL. Decided by
 *     `frameAdjacentOverlap`; a DISJOINT adjacency (`a*b*$`) stays accepted, and a
 *     `.`-greedy absorber tail that nothing can fail after (`…\\s*\\s*(.+)$`, the
 *     default's shape) is benign, while `q*q*$` and `\\w*\\w*.+b$` are caught.
 *
 * Best-effort and conservative, NOT a completeness proof: ReDoS detection is
 * undecidable, and a shape it misses still cannot hang the server because the
 * caller pairs it with the hard worker sink-bound `matchLinesBounded`
 * (`tests/redos-guard.test.ts` pins one such residual miss). It MAY over-flag —
 * `(cat|car)+` (shared first char), `(a?b)+` / `(\\w+\\s)+` (variable but anchored)
 * — and the `tests/redos-fuzz.test.ts` harness times every SAFE-classified
 * pattern of its corpus against the real engine as the empirical backstop. For a
 * security guard, a rare false positive (caller simplifies / omits the override)
 * beats a hung event loop.
 *
 * Honors char-classes (`[...]` contents are literal) and backslash escapes
 * (`\(`, `\+`, `\|` are literals). Still best-effort — ReDoS detection is
 * undecidable in general — so the caller also pairs it with
 * {@link MAX_QUESTION_PATTERN_LEN}.
 *
 * @param src - The raw regex source the caller wants to compile.
 * @returns true if the pattern risks catastrophic backtracking.
 * @example
 * ```ts
 * isCatastrophicRegex("(a+)+$");        // true  — nested unbounded quantifiers
 * isCatastrophicRegex("(a|a)+$");       // true  — ambiguous alternation under +
 * isCatastrophicRegex("(a?b|b)+$");     // true  — optional leading atom overlaps (rc.25)
 * isCatastrophicRegex("(a?){25}");      // true  — nullable body under repetition (rc.25)
 * isCatastrophicRegex("(a{2,5})+");     // true  — variable-length body under + (rc.25)
 * isCatastrophicRegex("\\w*\\w*$");       // true  — adjacent overlapping quantifiers (rc.36)
 * isCatastrophicRegex("q*q*$");         // true  — overlap on a char no probe covered (M4-02)
 * isCatastrophicRegex("(ς|σ)+$");       // true  — /i folds ς and σ (M4-03)
 * isCatastrophicRegex("\\w*\\w*.+b$");    // true  — absorber tail that can fail (M4-04)
 * isCatastrophicRegex("a*b*$");         // false — adjacent but DISJOINT (linear)
 * isCatastrophicRegex("(a|b|c)+");      // false — disjoint alternation (linear)
 * isCatastrophicRegex("(.+){2,5}");     // false — variable body but BOUNDED outer
 * isCatastrophicRegex("^Q: (.+)$");     // false — single-level
 * isCatastrophicRegex("(?:a|b)\\s*c");  // false — alternation NOT unbounded-quantified
 * ```
 */
export function isCatastrophicRegex(src: string): boolean {
  const hadUnbounded: boolean[] = [false]; // per-frame: body has an unbounded quantifier
  const ambiguous: boolean[] = [false]; // per-frame: body has (or nested-bubbled) an ambiguous alternation
  const bodyStart: number[] = [0]; // per-frame: index where the group body begins
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      i++; // skip the escaped char — it's a literal / class shorthand, never meta
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      hadUnbounded.push(false);
      ambiguous.push(false);
      // Body begins after the `(` and any group-type prefix (`?:`, `?<name>`,
      // `?=`, `?!`, `?<=`, `?<!`) so branch-splitting sees the real branches.
      let bs = i + 1;
      if (src[bs] === "?") {
        const c2 = src[bs + 1];
        if (c2 === ":" || c2 === "=" || c2 === "!") bs += 2;
        else if (c2 === "<") {
          const c3 = src[bs + 2];
          if (c3 === "=" || c3 === "!")
            bs += 3; // lookbehind
          else {
            const gt = src.indexOf(">", bs); // named capture (?<name>
            bs = gt === -1 ? bs + 2 : gt + 1;
          }
        } else bs += 1;
      }
      bodyStart.push(bs);
      continue;
    }
    if (ch === ")") {
      const frameHad = hadUnbounded.pop() ?? false;
      const frameAmbiguous = ambiguous.pop() ?? false;
      const bs = bodyStart.pop() ?? i;
      // A group's body is ambiguous if a nested group bubbled ambiguity up OR
      // its own top-level alternation overlaps (`((a|a))+` → inner reaches outer).
      const body = src.slice(bs, i);
      // v3.10.0-rc.36: adjacent overlapping unbounded quantifiers INSIDE this group
      // body (`(\\w*\\w*)x`, `(a*a*)`) are catastrophic regardless of the outer
      // quantifier — the per-frame `hadUnbounded` flag alone never caught them.
      // exemptByAbsorber=false: the group's EXTERNAL continuation isn't visible
      // here, so any in-group adjacent overlap is treated as catastrophic.
      if (frameAdjacentOverlap(body, false)) return true;
      const bodyAmbiguous = frameAmbiguous || alternationBodyAmbiguous(body);
      // v3.9.0-rc.25: a NULLABLE body (can match empty) under an unbounded
      // quantifier is the classic `(a?)+` / `(\\s*)*` / `(a?){25}` ReDoS — each
      // repetition can consume nothing, so the backtracker partitions a long
      // input exponentially. `branchIsNullable` recurses into nested groups, so
      // `((a?))+` is caught here too (no separate bubble stack needed).
      const bodyNullable = splitTopLevelAlternation(body).some(branchIsNullable);
      const q = readUnboundedQuantifier(src, i + 1);
      // v3.9.0-rc.25: a VARIABLE-LENGTH body under an UNBOUNDED outer quantifier
      // partitions a long run super-linearly (`(a{2,5})+`, `(a[ab]?)+`). Gated on
      // `q.unbounded` so a BOUNDED outer like `(.+){2,5}` (≤5 reps → polynomial)
      // stays accepted. The fuzz harness found this whole class.
      const bodyVariable = q.unbounded && bodyHasVariableQuantifier(body);
      // Catastrophic if this group is unbounded-quantified AND its body either
      // nested an unbounded quantifier (star height ≥ 2), is an ambiguous
      // alternation (overlapping-alternation ReDoS), is nullable, or is
      // variable-length.
      if (q.unbounded && (frameHad || bodyAmbiguous || bodyNullable || bodyVariable)) return true;
      // Propagate to the parent frame.
      if (hadUnbounded.length > 0) {
        if (q.unbounded || frameHad) hadUnbounded[hadUnbounded.length - 1] = true;
        if (bodyAmbiguous) ambiguous[ambiguous.length - 1] = true;
      }
      i += q.length; // skip the quantifier chars we just consumed
      continue;
    }
    const q = readUnboundedQuantifier(src, i);
    if (q.unbounded && hadUnbounded.length > 0) {
      hadUnbounded[hadUnbounded.length - 1] = true;
    }
    if (q.length > 1) i += q.length - 1; // skip multi-char brace quantifiers
  }
  // v3.10.0-rc.36: the TOP-LEVEL frame (frame 0) is never popped (no `)` at depth
  // 0), so a bare `\\w*\\w*…$` / `a*a*…$` adjacency reaches here unflagged by the
  // pop logic above. Evaluate the same overlap check on the whole pattern, with
  // the absorber exemption (the full tail is visible → the safe-default shape
  // `…\s*[:\-]?\s*(.+)$` is correctly accepted).
  if (frameAdjacentOverlap(src, true)) return true;
  return false;
}

/**
 * Match `lines` against a caller-supplied regex `pattern` (compiled case-INsensitively)
 * on a WORKER THREAD, bounded by `budgetMs`. Returns `{ idx, q }` for every line whose
 * FIRST capture group matched (mirrors the `re.exec(line)?.[1]` contract
 * {@link getOpenQuestions} uses). The worker isolates V8's backtracking off the main
 * event loop and the timeout terminates it, so even a catastrophic-backtracking pattern
 * the best-effort static {@link isCatastrophicRegex} guard MISSED can never hang the
 * server — it's rejected fail-closed when the budget elapses. An invalid pattern rejects
 * with a clear error. This is the HARD ReDoS sink-bound; the static guard is a cheap
 * pre-filter in front of it.
 *
 * `budgetMs` bounds MATCHING ONLY. The clock starts when the worker reaches
 * `online`, and worker startup is bounded separately by
 * {@link MAX_QUESTION_WORKER_SPAWN_MS} with its own distinct error — a hang and
 * a slow pattern are different failures and must not be reported as one.
 * `onMatchingMs`, when supplied, receives the worker's OWN measured matching
 * duration so a caller accumulating a cross-batch budget charges matching
 * rather than thread overhead (v4 CL-B1a).
 * @internal v3.10.0-rc.39 — closes the static-detector residual the rc.36 re-sweep found.
 */
export function matchLinesBounded(
  pattern: string,
  lines: readonly string[],
  budgetMs: number,
  onMatchingMs?: (ms: number) => void
): Promise<{ idx: number; q: string }[]> {
  if (typeof pattern !== "string") throw new TypeError("pattern must be a string");
  if (!Array.isArray(lines) || lines.some((line) => typeof line !== "string")) {
    throw new TypeError("lines must be an array of strings");
  }
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_QUESTION_SCAN_MS) {
    throw new RangeError(`budgetMs must be a positive safe integer <= ${MAX_QUESTION_SCAN_MS}`);
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      "const{parentPort,workerData}=require('node:worker_threads');" +
        "try{const re=new RegExp(workerData.pattern,'i');const L=workerData.lines;const out=[];" +
        "const t0=Date.now();" +
        "for(let i=0;i<L.length;i++){const m=re.exec(L[i]);if(m&&m[1]!=null)out.push({idx:i,q:m[1]});}" +
        "parentPort.postMessage({ok:true,out,ms:Date.now()-t0});}" +
        "catch(e){parentPort.postMessage({ok:false,err:String((e&&e.message)||e)});}",
      { eval: true, workerData: { pattern, lines } }
    );
    let settled = false;
    let matchingTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(spawnTimer);
      if (matchingTimer !== undefined) clearTimeout(matchingTimer);
      // Join termination before resolving/rejecting so sequential batches apply
      // real worker backpressure instead of briefly overlapping worker teardown.
      void worker.terminate().then(fn, fn);
    };
    // Startup and matching are bounded SEPARATELY. A worker that never reaches
    // `online` has hung, which is not catastrophic backtracking; reporting it as
    // ReDoS would send the next reader hunting a pattern bug that does not exist.
    const spawnTimer = setTimeout(
      () =>
        settle(() =>
          reject(
            new Error(
              `obsidian_open_questions: regex worker did not start within ${MAX_QUESTION_WORKER_SPAWN_MS}ms ` +
                "(worker-thread startup failure, NOT a pattern problem)."
            )
          )
        ),
      MAX_QUESTION_WORKER_SPAWN_MS
    );
    worker.on("online", () => {
      if (settled) return;
      clearTimeout(spawnTimer);
      matchingTimer = setTimeout(
        () =>
          settle(() =>
            reject(
              new Error(
                `obsidian_open_questions: pattern rejected — matching exceeded the ${budgetMs}ms safe budget ` +
                  "(likely catastrophic backtracking / ReDoS). Simplify the pattern or omit it to use the safe default."
              )
            )
          ),
        budgetMs
      );
    });
    worker.on("message", (msg: { ok: boolean; out?: { idx: number; q: string }[]; err?: string; ms?: number }) =>
      settle(() => {
        if (msg.ok) {
          if (onMatchingMs !== undefined && Number.isFinite(msg.ms)) onMatchingMs(Math.max(0, msg.ms ?? 0));
          resolve(msg.out ?? []);
        } else {
          reject(new Error(`obsidian_open_questions: invalid pattern — ${msg.err ?? "could not compile"}`));
        }
      })
    );
    worker.on("error", (e) => settle(() => reject(e instanceof Error ? e : new Error(String(e)))));
  });
}

function narrowOpenQuestionLimit(
  value: number | undefined,
  production: number,
  name: keyof OpenQuestionAdmissionLimits
): number {
  if (value === undefined) return production;
  if (!Number.isSafeInteger(value) || value < 1 || value > production) {
    throw new RangeError(
      `obsidian_open_questions: ${name} must be a positive safe integer no greater than ${production}`
    );
  }
  return value;
}

function normalizeOpenQuestionLimits(
  overrides: Partial<OpenQuestionAdmissionLimits> | undefined
): OpenQuestionAdmissionLimits {
  const d = DEFAULT_OPEN_QUESTION_ADMISSION_LIMITS;
  return {
    maxNotes: narrowOpenQuestionLimit(overrides?.maxNotes, d.maxNotes, "maxNotes"),
    maxVisitedEntries: narrowOpenQuestionLimit(overrides?.maxVisitedEntries, d.maxVisitedEntries, "maxVisitedEntries"),
    maxNoteUtf8Bytes: narrowOpenQuestionLimit(overrides?.maxNoteUtf8Bytes, d.maxNoteUtf8Bytes, "maxNoteUtf8Bytes"),
    maxTextUtf8Bytes: narrowOpenQuestionLimit(overrides?.maxTextUtf8Bytes, d.maxTextUtf8Bytes, "maxTextUtf8Bytes"),
    maxLines: narrowOpenQuestionLimit(overrides?.maxLines, d.maxLines, "maxLines"),
    maxSingleLineUtf8Bytes: narrowOpenQuestionLimit(
      overrides?.maxSingleLineUtf8Bytes,
      d.maxSingleLineUtf8Bytes,
      "maxSingleLineUtf8Bytes"
    ),
    maxLineUtf8Bytes: narrowOpenQuestionLimit(overrides?.maxLineUtf8Bytes, d.maxLineUtf8Bytes, "maxLineUtf8Bytes"),
    maxCandidates: narrowOpenQuestionLimit(overrides?.maxCandidates, d.maxCandidates, "maxCandidates"),
    maxCandidateUtf8Bytes: narrowOpenQuestionLimit(
      overrides?.maxCandidateUtf8Bytes,
      d.maxCandidateUtf8Bytes,
      "maxCandidateUtf8Bytes"
    ),
    maxWorkerBatchCandidates: narrowOpenQuestionLimit(
      overrides?.maxWorkerBatchCandidates,
      d.maxWorkerBatchCandidates,
      "maxWorkerBatchCandidates"
    ),
    maxWorkerBatchUtf8Bytes: narrowOpenQuestionLimit(
      overrides?.maxWorkerBatchUtf8Bytes,
      d.maxWorkerBatchUtf8Bytes,
      "maxWorkerBatchUtf8Bytes"
    ),
    maxResultUtf8Bytes: narrowOpenQuestionLimit(
      overrides?.maxResultUtf8Bytes,
      d.maxResultUtf8Bytes,
      "maxResultUtf8Bytes"
    ),
    maxWorkerOverheadMs: narrowOpenQuestionLimit(
      overrides?.maxWorkerOverheadMs,
      d.maxWorkerOverheadMs,
      "maxWorkerOverheadMs"
    )
  };
}

function addOpenQuestionBudget(label: string, used: number, amount: number, limit: number): number {
  if (!Number.isSafeInteger(amount) || amount < 0 || used > limit - amount) {
    throw new RangeError(`obsidian_open_questions: ${label} exceeds the complete-scan limit of ${limit}`);
  }
  return used + amount;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

interface OpenQuestionCandidate {
  text: string;
  relPath: string;
  basename: string;
  lineNo: number;
  heading: string | null;
  mtimeMs: number;
}

interface OpenQuestionRank {
  mtimeMs: number;
  sequence: number;
}

interface RankedOpenQuestion extends OpenQuestionRank {
  value: OpenQuestion;
  serializedBytes: number;
}

function compareOpenQuestionRank(a: OpenQuestionRank, b: OpenQuestionRank): number {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
  return a.sequence - b.sequence;
}

function siftWorstOpenQuestionUp(heap: RankedOpenQuestion[], index: number): void {
  let child = index;
  while (child > 0) {
    const parent = Math.floor((child - 1) / 2);
    const parentValue = heap[parent];
    const childValue = heap[child];
    if (!parentValue || !childValue || compareOpenQuestionRank(parentValue, childValue) >= 0) return;
    heap[parent] = childValue;
    heap[child] = parentValue;
    child = parent;
  }
}

function siftWorstOpenQuestionDown(heap: RankedOpenQuestion[], index: number): void {
  let parent = index;
  while (true) {
    const left = parent * 2 + 1;
    const right = left + 1;
    let worst = parent;
    const worstValue = heap[worst];
    const leftValue = heap[left];
    if (worstValue && leftValue && compareOpenQuestionRank(leftValue, worstValue) > 0) worst = left;
    const candidateWorst = heap[worst];
    const rightValue = heap[right];
    if (candidateWorst && rightValue && compareOpenQuestionRank(rightValue, candidateWorst) > 0) worst = right;
    if (worst === parent) return;
    const parentValue = heap[parent];
    const swapValue = heap[worst];
    if (!parentValue || !swapValue) return;
    heap[parent] = swapValue;
    heap[worst] = parentValue;
    parent = worst;
  }
}

function retainOldestOpenQuestion(
  heap: RankedOpenQuestion[],
  item: Omit<RankedOpenQuestion, "serializedBytes">,
  limit: number,
  retainedBytes: number,
  maxResultUtf8Bytes: number
): number {
  const worst = heap[0];
  if (heap.length >= limit && worst && compareOpenQuestionRank(item, worst) >= 0) {
    return retainedBytes;
  }
  const serializedBytes = utf8Bytes(JSON.stringify(item.value));
  const replacedBytes = heap.length >= limit && worst ? worst.serializedBytes : 0;
  const nextBytes = retainedBytes - replacedBytes;
  if (serializedBytes > maxResultUtf8Bytes - nextBytes) {
    throw new RangeError(
      `obsidian_open_questions: exact top-${limit} result exceeds ${maxResultUtf8Bytes} serialized UTF-8 bytes`
    );
  }
  const retained: RankedOpenQuestion = { ...item, serializedBytes };
  if (heap.length < limit) {
    heap.push(retained);
    siftWorstOpenQuestionUp(heap, heap.length - 1);
  } else {
    heap[0] = retained;
    siftWorstOpenQuestionDown(heap, 0);
  }
  return nextBytes + serializedBytes;
}

function validateOpenQuestionMatches(
  matches: readonly { idx: number; q: string }[],
  batchLength: number
): { idx: number; q: string }[] {
  if (!Array.isArray(matches) || matches.length > batchLength) {
    throw new Error("obsidian_open_questions: regex worker returned an invalid match batch");
  }
  const seen = new Set<number>();
  const admitted: { idx: number; q: string }[] = [];
  for (const match of matches) {
    if (
      typeof match !== "object" ||
      match === null ||
      !Number.isSafeInteger(match.idx) ||
      match.idx < 0 ||
      match.idx >= batchLength ||
      typeof match.q !== "string" ||
      seen.has(match.idx)
    ) {
      throw new Error("obsidian_open_questions: regex worker returned an invalid match batch");
    }
    seen.add(match.idx);
    admitted.push({ idx: match.idx, q: match.q });
  }
  admitted.sort((a, b) => a.idx - b.idx);
  return admitted;
}

/**
 * Surface unresolved threads — `Open question:` / `Q:` / `TODO?` / `??`
 * markers across the vault.
 *
 * Karpathy and ML PKM workflows use these as deferred-thinking markers.
 * This tool returns every such line with source path, context heading,
 * and `age_days` for staleness ranking. Sorted oldest-first so aging
 * questions surface for the agent to nudge the user about.
 *
 * Scans `parsed.body` (frontmatter excluded) so YAML lines containing
 * "Q:"-ish tokens don't pollute results. The default matcher is
 * case-insensitive and accepts list-bullets / quote / heading prefixes
 * before the marker. Override `pattern` for a custom regex.
 *
 * @param vault - The vault.
 * @param args - All optional. `folder` restricts the scan. `limit`
 *   defaults to 100. `pattern` overrides the default matcher regex.
 * @param execution - Internal narrowing/matcher seams for bounded tests. MCP
 *   callers cannot provide this strict-schema-excluded argument.
 * @returns Sorted `OpenQuestion[]` (oldest first by exact mtime, with stable
 *   scan-order ties); throws instead of returning a partial inventory.
 * @throws {VaultPathError} If `folder` resolves outside the vault.
 * @example
 * ```ts
 * const qs = await getOpenQuestions(vault, { folder: "Reading", limit: 30 });
 * for (const q of qs.slice(0, 5)) {
 *   console.log(`${q.source_path}:${q.line} [${q.age_days}d ago] ${q.question}`);
 * }
 * ```
 */
export async function getOpenQuestions(
  vault: Vault,
  args: { folder?: string; limit?: number; pattern?: string; scanBudgetMs?: number },
  execution: OpenQuestionExecutionOptions = {}
): Promise<OpenQuestion[]> {
  const limits = normalizeOpenQuestionLimits(execution.limits);
  await vault.ensureExists();
  const limit = args.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new RangeError("obsidian_open_questions: limit must be a positive safe integer <= 500");
  }
  const scanBudgetMs = args.scanBudgetMs ?? MAX_QUESTION_SCAN_MS;
  if (!Number.isSafeInteger(scanBudgetMs) || scanBudgetMs < 1 || scanBudgetMs > MAX_QUESTION_SCAN_MS) {
    throw new RangeError(
      `obsidian_open_questions: scanBudgetMs must be a positive safe integer <= ${MAX_QUESTION_SCAN_MS}`
    );
  }
  // Default pattern: "Open question:" / "Open question -" / "Q:" / "TODO?" / "??"
  // followed by space + question text. Anchored at line start (with optional
  // list-bullet / quote / heading prefix).
  // Default pattern matches deferred-thinking markers at line start (with
  // optional list-bullet / quote / heading prefix). Single-line `i` flag —
  // we apply it line-by-line below.
  const defaultPat = "^\\s*(?:[#\\->\\*\\d\\.]+\\s+)?(?:open\\s+question|q|todo\\?|\\?\\?)\\s*[:\\-]?\\s*(.+)$";
  // ReDoS guard (v3.9.0-rc.9 audit): the default pattern is safe, but a
  // caller-supplied override is compiled into V8's backtracking engine and
  // run against every line of every note — an unbounded regex would be a
  // remote DoS on serve-http. Reject over-long or catastrophic patterns
  // BEFORE compiling. See isCatastrophicRegex / MAX_QUESTION_PATTERN_LEN.
  // ReDoS defense (rc.9 + rc.39): the safe default is matched inline; a CALLER-
  // supplied override is (1) length-capped + cheaply pre-filtered by the best-effort
  // isCatastrophicRegex denylist (rejects OBVIOUS shapes without spawning a worker),
  // then (2) HARD-bounded by matching on a WORKER THREAD with a wall-clock budget
  // (matchLinesBounded below) — so even a shape the denylist misses (ReDoS is
  // undecidable; a rc.36 re-sweep confirmed a residual tail) can never hang the
  // event loop. See MAX_QUESTION_SCAN_MS. The worker compiles the pattern itself.
  if (args.pattern !== undefined) {
    if (typeof args.pattern !== "string") {
      throw new TypeError("obsidian_open_questions: pattern must be a string");
    }
    if (args.pattern.length > MAX_QUESTION_PATTERN_LEN) {
      throw new Error(
        `obsidian_open_questions: pattern too long (${args.pattern.length} > ${MAX_QUESTION_PATTERN_LEN} chars). ` +
          "Simplify it or omit it to use the safe default."
      );
    }
    if (isCatastrophicRegex(args.pattern)) {
      throw new Error(
        "obsidian_open_questions: pattern rejected — it risks catastrophic backtracking (ReDoS) via " +
          "nested unbounded quantifiers (e.g. `(a+)+`, `(.*)*`) or an unbounded-quantified alternation " +
          "(e.g. `(a|a)+`, `(a|ab)*`). Simplify the pattern or omit it to use the safe default."
      );
    }
  }

  // The legacy materialize-then-truncate path bounded only the already-built
  // result inventory. The incremental walker bounds traversal + inventory
  // BEFORE allocation and carries an explicit completeness receipt. Returning
  // a partial "oldest" set would be a lie, so every incomplete walk fails closed.
  const listing = await vault.listFilesByExtensionsBounded(
    [".md"],
    limits.maxNotes,
    limits.maxVisitedEntries,
    args.folder
  );
  if (!listing.complete) {
    throw new Error(
      `obsidian_open_questions: exact results require a complete vault inventory; ` +
        `bounded walk stopped within ${limits.maxNotes} notes / ${limits.maxVisitedEntries} visited entries`
    );
  }
  if (listing.entries.length > limits.maxNotes) {
    throw new Error("obsidian_open_questions: bounded vault walker returned too many notes");
  }

  // Production entries carry byte sizes, so reject an impossible aggregate
  // before the first note read. Synthetic FileEntry callers may omit sizeBytes;
  // the decoded-content charge below remains authoritative for every note.
  let listedTextBytes = 0;
  for (const entry of listing.entries) {
    if (entry.sizeBytes === undefined) continue;
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw new Error("obsidian_open_questions: bounded vault walker returned an invalid note size");
    }
    if (entry.sizeBytes > limits.maxNoteUtf8Bytes) {
      throw new RangeError(
        `obsidian_open_questions: one note exceeds the ${limits.maxNoteUtf8Bytes} UTF-8 byte scan limit`
      );
    }
    listedTextBytes = addOpenQuestionBudget(
      "listed note text",
      listedTextBytes,
      entry.sizeBytes,
      limits.maxTextUtf8Bytes
    );
  }

  const now = Date.now();
  const defaultMatcher = new RegExp(defaultPat, "i");
  const matchBatch = execution.matchBatch ?? matchLinesBounded;
  // Remaining matching budget is charged only around matchBatch. Starting a
  // wall-clock deadline before the uncached walk would reject a legitimate
  // pattern as ReDoS after a slow note read.
  //
  // v4 CL-B1a — and only the MATCHING half of matchBatch is charged. Each batch
  // spawns and joins a worker thread; billing that fixed overhead to a ReDoS
  // budget meant a large vault could exhaust the budget without any pattern
  // being slow, rejecting a legitimate pattern with a "catastrophic
  // backtracking" message that named the wrong cause. The worker reports its
  // own matching time; wall time is only the fallback when a caller-injected
  // matcher does not report one.
  let matchingRemainingMs = args.pattern === undefined ? 0 : scanBudgetMs;
  let overheadRemainingMs = limits.maxWorkerOverheadMs;
  const heap: RankedOpenQuestion[] = [];
  let retainedResultBytes = 0;
  let sequence = 0;
  let textBytes = 0;
  let lineCount = 0;
  let lineBytes = 0;
  let candidateCount = 0;
  let candidateBytes = 0;
  let batchBytes = 0;
  const batch: OpenQuestionCandidate[] = [];

  const retainMatch = (candidate: OpenQuestionCandidate, question: string): void => {
    const value: OpenQuestion = {
      question: question.trim(),
      source_path: candidate.relPath,
      source_title: stripMd(candidate.basename),
      context_heading: candidate.heading,
      line: candidate.lineNo,
      age_days: Math.round((now - candidate.mtimeMs) / (24 * 3600 * 1000)),
      mtime: new Date(candidate.mtimeMs).toISOString()
    };
    retainedResultBytes = retainOldestOpenQuestion(
      heap,
      { value, mtimeMs: candidate.mtimeMs, sequence },
      limit,
      retainedResultBytes,
      limits.maxResultUtf8Bytes
    );
    sequence += 1;
  };

  const matchingTimeout = (): Error =>
    new Error(
      `obsidian_open_questions: pattern rejected — matching exceeded the ${scanBudgetMs}ms safe budget ` +
        "(likely catastrophic backtracking / ReDoS). Simplify the pattern or omit it to use the safe default."
    );

  const overheadExhausted = (): Error =>
    new Error(
      `obsidian_open_questions: scan abandoned — regex-worker startup and teardown exceeded the ` +
        `${limits.maxWorkerOverheadMs}ms aggregate budget for one request. This is a scan-cost limit, ` +
        "NOT a pattern problem: narrow the search with `folder`, or omit `pattern` to use the safe default."
    );

  const flushCandidateBatch = async (): Promise<void> => {
    if (batch.length === 0 || args.pattern === undefined) return;
    if (matchingRemainingMs < 1) throw matchingTimeout();
    const batchLines = batch.map((candidate) => candidate.text);
    const matchingStartedMs = Date.now();
    let reportedMatchingMs: number | undefined;
    const rawMatches = await matchBatch(args.pattern, batchLines, Math.min(scanBudgetMs, matchingRemainingMs), (ms) => {
      reportedMatchingMs = ms;
    });
    const wallMs = Date.now() - matchingStartedMs;
    matchingRemainingMs -= reportedMatchingMs ?? wallMs;
    // AUD-1 — the time that was NOT matching still has to be bounded somewhere.
    // Keeping it out of the ReDoS budget was right; leaving it unbounded was not,
    // because the per-worker startup limit is per worker and a vault with many
    // batches multiplies it. The two failures stay distinct: this one says the
    // scan cost too much, not that the pattern is catastrophic.
    if (reportedMatchingMs !== undefined) {
      overheadRemainingMs -= Math.max(0, wallMs - reportedMatchingMs);
      if (overheadRemainingMs < 0) throw overheadExhausted();
    }
    for (const match of validateOpenQuestionMatches(rawMatches, batch.length)) {
      const candidate = batch[match.idx];
      if (!candidate) throw new Error("obsidian_open_questions: regex worker returned an invalid match index");
      retainMatch(candidate, match.q);
    }
    batch.length = 0;
    batchBytes = 0;
  };

  for (const entry of listing.entries) {
    const { content, parsed, mtimeMs } = await vault.readNoteUncached(entry.absPath, entry.mtimeMs);
    if (!Number.isFinite(mtimeMs) || Number.isNaN(new Date(mtimeMs).getTime())) {
      throw new Error("obsidian_open_questions: note has an invalid modification time");
    }
    const noteBytes = utf8Bytes(content);
    if (noteBytes > limits.maxNoteUtf8Bytes) {
      throw new RangeError(
        `obsidian_open_questions: one note exceeds the ${limits.maxNoteUtf8Bytes} UTF-8 byte scan limit`
      );
    }
    textBytes = addOpenQuestionBudget("note text", textBytes, noteBytes, limits.maxTextUtf8Bytes);

    // The canonical structure iterator excludes frontmatter and reports fence +
    // heading state. Every line is charged before inspection; every candidate is
    // charged before either inline matching or bounded-batch retention.
    let currentHeading: string | null = null;
    for (const line of iterateBodyLines(parsed)) {
      const text = stripTrailingLineEnds(line.text);
      const currentLineBytes = utf8Bytes(text);
      lineCount = addOpenQuestionBudget("body line count", lineCount, 1, limits.maxLines);
      if (currentLineBytes > limits.maxSingleLineUtf8Bytes) {
        throw new RangeError(
          `obsidian_open_questions: one body line exceeds ${limits.maxSingleLineUtf8Bytes} UTF-8 bytes`
        );
      }
      lineBytes = addOpenQuestionBudget("body line text", lineBytes, currentLineBytes, limits.maxLineUtf8Bytes);
      if (line.inFence) continue;
      // FA-09 — a heading is a matchable line. The default pattern accepts a
      // heading prefix (`(?:[#\->\*\d\.]+\s+)?`), and tool-registry.ts plus
      // docs/api.md both promise one, but skipping every heading before the
      // matcher made `# Q: …` / `## Open question: …` unreachable while `- Q:`
      // and `> Q:` worked. The heading is recorded first, so a heading that is
      // itself a marker is its own context_heading, and then it flows through
      // the ordinary candidate path — including the budget accounting, since a
      // heading is now admitted work. Fenced lines are still skipped above, and
      // a heading with empty text (the degenerate `# ###`) still leaves
      // currentHeading untouched.
      if (line.heading?.text) currentHeading = line.heading.text;

      const currentCandidateBytes =
        currentLineBytes +
        utf8Bytes(entry.relPath) +
        utf8Bytes(entry.basename) +
        (currentHeading === null ? 0 : utf8Bytes(currentHeading));
      candidateCount = addOpenQuestionBudget("candidate count", candidateCount, 1, limits.maxCandidates);
      candidateBytes = addOpenQuestionBudget(
        "candidate metadata",
        candidateBytes,
        currentCandidateBytes,
        limits.maxCandidateUtf8Bytes
      );
      const candidate: OpenQuestionCandidate = {
        text,
        relPath: entry.relPath,
        basename: entry.basename,
        lineNo: line.line,
        heading: currentHeading,
        mtimeMs
      };

      if (args.pattern === undefined) {
        const match = defaultMatcher.exec(text);
        if (match?.[1] !== undefined) retainMatch(candidate, match[1]);
        continue;
      }
      if (currentLineBytes > limits.maxWorkerBatchUtf8Bytes) {
        throw new RangeError(
          `obsidian_open_questions: one regex candidate exceeds the ${limits.maxWorkerBatchUtf8Bytes} UTF-8 byte worker-batch limit`
        );
      }
      if (
        batch.length >= limits.maxWorkerBatchCandidates ||
        currentLineBytes > limits.maxWorkerBatchUtf8Bytes - batchBytes
      ) {
        await flushCandidateBatch();
      }
      batch.push(candidate);
      batchBytes += currentLineBytes;
    }
  }
  await flushCandidateBatch();

  // A max-heap retained only the genuinely oldest K while the complete scan
  // proceeded. Final sorting is bounded by `limit` (<=500), not vault size.
  heap.sort(compareOpenQuestionRank);
  return heap.map((item) => item.value);
}

// ─── obsidian_paper_audit (v1.5 — verify #paper notes have citations) ────────
// For each note tagged #paper (configurable), verify frontmatter has at least
// one of arxiv/doi/url/isbn. Also flag notes whose body contains an arxiv ID
// (e.g. "arxiv:2401.12345") but doesn't carry it in frontmatter — common after
// quick-capture from a chat.

/**
 * One flagged paper note returned by {@link paperAudit}.
 *
 * `proposed_frontmatter_patch` is a ready-to-apply YAML patch the agent
 * can hand to {@link frontmatterSet}. Null when the body has no detectable
 * identifiers either (the note really has no citation, manual fix needed).
 */
export interface PaperAuditFinding {
  /** Vault-relative path of the offending note. */
  path: string;
  /** `.md`-stripped basename for display. */
  title: string;
  /** Whether the note has any of arxiv/doi/url/isbn in frontmatter. */
  has_frontmatter_citation: boolean;
  /** Identifiers detected in body text (deduplicated, URLs capped at 3). */
  found_in_body: { arxiv: string[]; doi: string[]; url: string[] };
  /** A ready-to-apply `{ arxiv | doi | url }` patch — or null. */
  proposed_frontmatter_patch: Record<string, string> | null;
  /** Human-readable description of the issue. */
  message: string;
}

/**
 * Audit `#paper`-tagged notes for missing citation metadata.
 *
 * Scans every note carrying the configured tag and verifies frontmatter has
 * at least one of `arxiv` / `doi` / `url` / `isbn`. Notes with detectable
 * identifiers in body text (e.g. `arxiv:2401.12345` from quick-capture)
 * but missing frontmatter receive an actionable `proposed_frontmatter_patch`.
 *
 * @param vault - The vault.
 * @param args - All optional. `tag` defaults to `"paper"` (leading `#`
 *   stripped if provided). `folder` restricts the scan. `limit` defaults
 *   to 100.
 * @returns `{ scanned, flagged }` — `scanned` counts notes carrying the
 *   tag; `flagged` is the subset with missing frontmatter citation.
 * @throws {VaultPathError} If `folder` resolves outside the vault.
 * @example
 * ```ts
 * const audit = await paperAudit(vault, { tag: "paper", limit: 50 });
 * console.log(`${audit.flagged.length}/${audit.scanned} papers need citation`);
 * for (const p of audit.flagged) {
 *   if (p.proposed_frontmatter_patch) {
 *     await frontmatterSet(vault, { path: p.path, set: p.proposed_frontmatter_patch });
 *   }
 * }
 * ```
 */
export async function paperAudit(
  vault: Vault,
  args: { tag?: string; folder?: string; limit?: number }
): Promise<{ scanned: number; flagged: PaperAuditFinding[] }> {
  await vault.ensureExists();
  const tag = foldTag(args.tag ?? "paper");
  const limit = args.limit ?? 100;
  const entries = await vault.listMarkdown(args.folder);

  const arxivRe = /\barxiv[:\s]*([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)\b/gi;
  const doiRe = /\bdoi[:\s]*(10\.\d{4,9}\/[\w\-._;()/:]+)/gi;
  const urlRe = /\bhttps?:\/\/[^\s<>")\]]+/g;

  let scanned = 0;
  const flagged: PaperAuditFinding[] = [];
  for (const e of entries) {
    if (flagged.length >= limit) break;
    const { parsed } = await vault.readNote(e.absPath, e.mtimeMs);
    const tagsLower = parsed.tags.map((t) => foldTag(t));
    if (!tagsLower.includes(tag)) continue;
    scanned += 1;

    const fm = parsed.frontmatter ?? {};
    const fmKeys = new Set(Object.keys(fm).map((k) => k.toLowerCase()));
    const hasFmCitation = fmKeys.has("arxiv") || fmKeys.has("doi") || fmKeys.has("url") || fmKeys.has("isbn");

    // Scan parsed.body so the frontmatter's own arxiv/doi keys don't get
    // re-detected as "found in body".
    const body = parsed.body;
    const arxivIds = [...body.matchAll(arxivRe)].map((m) => m[1]).filter((v): v is string => !!v);
    const doiIds = [...body.matchAll(doiRe)].map((m) => m[1]).filter((v): v is string => !!v);
    const urls = [...body.matchAll(urlRe)].map((m) => m[0]);
    const foundInBody = {
      arxiv: [...new Set(arxivIds)],
      doi: [...new Set(doiIds)],
      url: [...new Set(urls)].slice(0, 3)
    };

    const bodyHasAnyId = foundInBody.arxiv.length > 0 || foundInBody.doi.length > 0 || foundInBody.url.length > 0;
    // Clean ⇒ has a frontmatter citation. The body might cite OTHER papers,
    // but this note itself is properly identified.
    if (hasFmCitation) continue;

    let proposed: Record<string, string> | null = null;
    if (bodyHasAnyId) {
      proposed = {};
      if (foundInBody.arxiv[0]) proposed.arxiv = foundInBody.arxiv[0];
      if (foundInBody.doi[0]) proposed.doi = foundInBody.doi[0];
      if (foundInBody.url[0] && !proposed.arxiv && !proposed.doi) proposed.url = foundInBody.url[0];
    }

    const msg = bodyHasAnyId
      ? `${e.relPath} has identifiers in body (${[
          ...foundInBody.arxiv.map((v) => `arxiv:${v}`),
          ...foundInBody.doi.map((v) => `doi:${v}`)
        ]
          .slice(0, 2)
          .join(", ")}) but missing frontmatter`
      : `${e.relPath} has #${tag} but no arxiv/doi/url anywhere — citation missing`;

    flagged.push({
      path: e.relPath,
      title: stripMd(e.basename),
      has_frontmatter_citation: hasFmCitation,
      found_in_body: foundInBody,
      proposed_frontmatter_patch: proposed,
      message: msg
    });
  }
  return { scanned, flagged };
}

// ─── obsidian_find_path (v1.6 multi-hop graph traversal) ────────────────────
// BFS over the wikilink graph from `from` to `to`, returning the shortest path
// (sequence of notes connected by wikilinks) up to `max_depth` hops. Closes
// the gap aaronsb's plugin opened: "find paths between concepts" was the
// most-praised graph feature in the competitive audit. We use the shared
// EntryIndex memo so repeat calls in a session reuse the basename index for
// O(1) target resolution.

/**
 * One step of a graph traversal path returned by {@link findPath}.
 */
export interface PathStep {
  /** Vault-relative path of this step. */
  path: string;
  /** `.md`-stripped basename. */
  title: string;
  /** Wikilink raw text (`[[…]]` content) used to traverse FROM the previous
   *  step to this one. Empty on the source step. */
  via: string;
}

/**
 * Result of a {@link findPath} traversal.
 *
 * `found: false` + `hops: -1` indicates no path within `max_depth`.
 * `alternatives` is populated only when `args.include_alternatives` is true
 * and at least one same-length alternative exists.
 */
export interface FindPathResult {
  /** Source path (vault-relative, with `.md`). */
  from: string;
  /** Destination path. */
  to: string;
  /** Whether a path was found within `max_depth`. */
  found: boolean;
  /** Shortest path as a sequence of {@link PathStep}. Empty on miss. */
  path: PathStep[];
  /** Number of hops in `path`. -1 when not found. 0 for from = to. */
  hops: number;
  /** Up to 10 same-length alternatives, only when include_alternatives=true.
   *  The chosen path is included as the first entry: `tests/v16.test.ts` pins
   *  that both same-length siblings are reported, which only holds while it is
   *  part of the returned set. */
  alternatives?: PathStep[][];
}

/**
 * Find the shortest wikilink-graph path between two notes via BFS.
 *
 * Multi-hop graph traversal — closes the gap the competitive audit
 * surfaced ("find paths between concepts" was the most-praised graph
 * feature in competitor plugins). Returns the shortest path up to
 * `max_depth` hops; with `include_alternatives: true`, also returns up
 * to 10 same-length alternatives (useful for "show me different
 * connections").
 *
 * Uses the shared `EntryIndex` (basename → entries map) for O(1) target
 * resolution per hop, so repeat calls in a session reuse the index.
 * v1.8.1 perf fix: builds a `relPath → entry` map once before BFS
 * (pre-fix was O(N²) per visited node).
 *
 * @param vault - The vault.
 * @param args - One of `from` / `from_title` and one of `to` / `to_title`
 *   required. `max_depth` defaults to 5. `include_alternatives` defaults
 *   to false. `follow_embeds` defaults to true (include `![[embeds]]` as
 *   edges).
 * @returns A {@link FindPathResult}. When `found: false`, `path: []` and
 *   `hops: -1`.
 * @throws {Error} If from / to can't be resolved.
 * @example
 * ```ts
 * const r = await findPath(vault, {
 *   from_title: "Attention",
 *   to_title: "RLHF",
 *   max_depth: 4
 * });
 * if (r.found) {
 *   console.log(`${r.hops} hops:`, r.path.map(s => s.title).join(" → "));
 * }
 * ```
 */
export async function findPath(
  vault: Vault,
  args: {
    from?: string;
    from_title?: string;
    to?: string;
    to_title?: string;
    max_depth?: number;
    include_alternatives?: boolean;
    follow_embeds?: boolean;
  }
): Promise<FindPathResult> {
  await vault.ensureExists();
  const maxDepth = args.max_depth ?? 5;
  const includeAlts = args.include_alternatives === true;
  const followEmbeds = args.follow_embeds !== false;

  const fromArgs: { path?: string; title?: string } = {};
  if (args.from !== undefined) fromArgs.path = args.from;
  else if (args.from_title !== undefined) fromArgs.title = args.from_title;
  const fromEntry = await resolveTarget(vault, fromArgs);

  const toArgs: { path?: string; title?: string } = {};
  if (args.to !== undefined) toArgs.path = args.to;
  else if (args.to_title !== undefined) toArgs.title = args.to_title;
  const toEntry = await resolveTarget(vault, toArgs);

  if (fromEntry.absPath === toEntry.absPath) {
    return {
      from: fromEntry.relPath,
      to: toEntry.relPath,
      found: true,
      hops: 0,
      path: [{ path: fromEntry.relPath, title: stripMd(fromEntry.basename), via: "" }]
    };
  }

  const entries = await vault.listMarkdown();

  // BFS layer-by-layer. visited tracks shortest-known-depth so we don't
  // revisit at greater depths. We continue collecting at the depth where
  // we first hit the target IF include_alternatives is set.
  // v1.8.1 perf fix: build a relPath → entry map ONCE before the BFS loop.
  // Pre-fix: entries.find((e) => e.relPath === node.rel) was O(N) per visited
  // node, making the whole BFS O(N²) on large vaults.
  const byRel = new Map<string, FileEntry>();
  for (const e of entries) byRel.set(e.relPath, e);

  // v3.9.0-rc.34 (deep-audit R-5) — explicit visited-node cap. BFS is already
  // bounded by the vault's note count (each note is visited at most once) +
  // `maxDepth`, but on a very large, densely-wikilinked vault the per-layer
  // `readNote` I/O is unbounded work for an always-registered tool. This hard
  // cap bails gracefully (returns not-found) once an unreasonable number of
  // nodes has been expanded, bounding worst-case CPU/I/O regardless of vault
  // size — defense-in-depth against an adversarial/pathological graph.
  const MAX_VISITED = 50_000;
  /** FA-08 — retention bound for same-length alternatives. Previously `found`
   *  grew across the whole traversal and was sliced to this many only at the
   *  end, so a graph with many duplicate targets materialized every candidate
   *  before discarding all but ten. */
  const MAX_ALTERNATIVES = 10;
  /** Selection order for retained alternatives — identical to the sort applied
   *  at the end, so bounded retention during traversal yields exactly the same
   *  result set as the previous accumulate-then-slice behaviour. */
  const compareTrails = (a: PathStep[], b: PathStep[]): number =>
    a.length - b.length || (a[0]?.path ?? "").localeCompare(b[0]?.path ?? "");
  type FrontierEntry = { rel: string; trail: PathStep[] };
  const visited = new Set<string>([fromEntry.relPath]);
  let frontier: FrontierEntry[] = [
    { rel: fromEntry.relPath, trail: [{ path: fromEntry.relPath, title: stripMd(fromEntry.basename), via: "" }] }
  ];
  const found: PathStep[][] = [];
  let foundDepth = -1;

  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const next: FrontierEntry[] = [];
    for (const node of frontier) {
      const entry = byRel.get(node.rel);
      if (!entry) continue;
      const { parsed } = await vault.readNote(entry.absPath, entry.mtimeMs);
      const links = followEmbeds ? [...parsed.wikilinks, ...parsed.embeds] : parsed.wikilinks;
      for (const link of links) {
        const m = findBestMatch(entries, link.target, entry.relPath);
        if (!m) continue;
        if (visited.has(m.relPath) && m.absPath !== toEntry.absPath) continue;
        const newTrail: PathStep[] = [...node.trail, { path: m.relPath, title: stripMd(m.basename), via: link.raw }];
        if (m.absPath === toEntry.absPath) {
          if (foundDepth === -1) foundDepth = depth + 1;
          if (foundDepth === depth + 1) {
            if (!includeAlts) {
              found.push(newTrail);
              return {
                from: fromEntry.relPath,
                to: toEntry.relPath,
                found: true,
                hops: foundDepth,
                path: newTrail
              };
            }
            // FA-08 — keep the best MAX_ALTERNATIVES by `compareTrails` as
            // we go, inserting in order and dropping the worst. Same retained
            // set and same order as sorting everything at the end, but the
            // array never exceeds the bound regardless of how many duplicate
            // targets the traversal visits.
            let lo = 0;
            let hi = found.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (compareTrails(found[mid] as PathStep[], newTrail) <= 0) lo = mid + 1;
              else hi = mid;
            }
            if (lo < MAX_ALTERNATIVES) {
              found.splice(lo, 0, newTrail);
              if (found.length > MAX_ALTERNATIVES) found.length = MAX_ALTERNATIVES;
            }
          }
        } else {
          visited.add(m.relPath);
          next.push({ rel: m.relPath, trail: newTrail });
        }
      }
      // R-5 cap — stop expanding once we've visited an unreasonable number of
      // nodes. Returns whatever's been found so far (or not-found); never hangs.
      if (visited.size >= MAX_VISITED) {
        frontier = [];
        break;
      }
    }
    if (foundDepth !== -1 && depth + 1 === foundDepth) break;
    frontier = next;
  }

  if (found.length > 0) {
    found.sort(compareTrails);
    const first = found[0];
    if (!first) {
      return { from: fromEntry.relPath, to: toEntry.relPath, found: false, hops: -1, path: [] };
    }
    const result: FindPathResult = {
      from: fromEntry.relPath,
      to: toEntry.relPath,
      found: true,
      hops: foundDepth,
      path: first
    };
    if (includeAlts) result.alternatives = found.slice(0, MAX_ALTERNATIVES);
    return result;
  }

  return { from: fromEntry.relPath, to: toEntry.relPath, found: false, hops: -1, path: [] };
}

// ─── obsidian_open_in_ui (v1.6 cyanheads pattern) ───────────────────────────
// Returns an obsidian:// URI for hand-off to the desktop app. No filesystem or
// network side effect — the URI emission lets the agent say "open this in
// Obsidian" without enquire-mcp needing to coordinate with the running app.

/**
 * Result of {@link openInUi} — an `obsidian://` URI ready to hand off to
 * the desktop app.
 */
export interface OpenInUiResult {
  /** Full `obsidian://open?...` URI. */
  uri: string;
  /** Vault name as derived from the root folder leaf. */
  vault_name: string;
  /** Vault-relative path of the target note. */
  path: string;
  /** `.md`-stripped basename for display. */
  title: string;
}

/**
 * Emit an `obsidian://` URI for hand-off to the Obsidian desktop app.
 *
 * No filesystem or network side effect — the URI emission lets the agent
 * say "open this in Obsidian" without enquire-mcp needing to coordinate
 * with the running app (pattern from cyanheads' Obsidian MCP). The vault
 * name is the leaf of the vault root path; Obsidian matches by name OR by
 * file's absolute path, so this works even when the user opened the vault
 * under a different name client-side.
 *
 * @param vault - The vault.
 * @param args - One of `path` or `title` required. `new_pane: true` opens
 *   the note in a new pane.
 * @returns An {@link OpenInUiResult}. The caller is responsible for
 *   actually emitting the URI (e.g. via the MCP client surface or stdout).
 * @throws {Error} If target can't be resolved.
 * @example
 * ```ts
 * const r = await openInUi(vault, {
 *   path: "Reference/Article.md",
 *   new_pane: true
 * });
 * console.log(r.uri); // → obsidian://open?vault=Vault&file=Reference/Article&newpane=true
 * ```
 */
export async function openInUi(
  vault: Vault,
  args: { path?: string; title?: string; new_pane?: boolean }
): Promise<OpenInUiResult> {
  await vault.ensureExists();
  const target = await resolveTarget(vault, args);
  // Vault name = leaf of the vault root path. obsidian:// matches by name OR
  // by the file's absolute path; if the user opened the vault from a
  // different name in Obsidian, the file argument still resolves correctly.
  const vaultName = path.basename(vault.root);
  const noteRel = stripMd(target.relPath);
  const params = new URLSearchParams({ vault: vaultName, file: noteRel });
  if (args.new_pane) params.set("newpane", "true");
  return {
    uri: `obsidian://open?${params.toString()}`,
    vault_name: vaultName,
    path: target.relPath,
    title: stripMd(target.basename)
  };
}

// ─── obsidian_context_pack (v2.2.0 — token-budgeted vault context export) ───
// Smart Connections' "Send to Smart Context" pattern, MCP-native. Takes a
// query, runs hybrid retrieval, gathers note bodies + 1-line backlink
// summaries + recent daily notes, deduplicates, packs to a token budget,
// returns one ready-to-paste markdown string. The agent doesn't have to
// orchestrate 5 separate tool calls — one tool, one context blob.
//
// Why MCP-native > Obsidian-only: Smart Context only works inside Obsidian.
// The result is one plain-text bundle, so it can be pasted into any chat.

/**
 * Arguments for {@link contextPack}.
 */
export interface ContextPackArgs {
  /** Topic / question to gather context for. */
  query: string;
  /**
   * Atomic sub-questions for opt-in coverage-aware retrieval. Each is searched
   * independently; the best available unique candidate per non-empty
   * sub-question is reserved before RRF fills the remaining note slots.
   */
  subqueries?: string[];
  /** Approximate token budget for the bundle. ~4 chars/token assumption. Default 4000. */
  budget_tokens?: number;
  /** Restrict retrieval to this folder. */
  folder?: string;
  /** Include backlinks of top-K notes (1-line each)? Default true. */
  include_backlinks?: boolean;
  /** Include the last N daily notes? Default 0 (off). Set to 3 for "what was I doing recently". */
  recent_dailies?: number;
}

/**
 * Result of {@link contextPack} — a ready-to-paste markdown bundle.
 *
 * `bundle` is the full markdown blob the caller can paste into any AI
 * chat. `sections` exposes per-section byte counts so the agent can
 * report what's inside ("4 notes + 12 backlinks + 3 daily notes").
 * `estimated_tokens` uses the ~4 chars/token heuristic for English /
 * Cyrillic; CJK estimates run higher (real tokenization is
 * model-dependent).
 */
export interface ContextPackResult {
  /** Echo of the input query. */
  query: string;
  /** The packed markdown bundle ready to paste into an AI chat. */
  bundle: string;
  /** Approximate token count (chars / 4). */
  estimated_tokens: number;
  /** Echo of the input budget. */
  budget_tokens: number;
  /** Per-section byte counts for observability. */
  sections: {
    notes: number;
    backlinks: number;
    dailies: number;
  };
  /** Top-K hit paths included in the bundle. */
  included_notes: string[];
  /**
   * Ranked PDF candidates deliberately not parsed as Markdown. Follow up with
   * `obsidian_read_pdf` on the smallest useful page range before treating
   * them as inspected evidence.
   */
  skipped_pdf_candidates: string[];
  /**
   * Present only when at least one distinct `subqueries[]` entry was searched.
   * This is a candidate trace, not a claim that a concept is proven.
   */
  research?: {
    /** Coverage-first selection followed by RRF fill. */
    strategy: "coverage_slots_then_rrf";
    /** Number of full hybrid-search pipelines executed for this pack. */
    search_calls: number;
    /** Bounded candidate/selection trace per normalized query. */
    queries: ResearchQueryTrace[];
    /** Queries whose search returned no candidates. */
    zero_hit_queries: string[];
  };
}

/**
 * Token-budgeted vault context export — runs hybrid retrieval, gathers Markdown
 * note bodies + backlinks + recent dailies, packs them to a token budget, and
 * returns one ready-to-paste markdown blob. Ranked PDF candidates are returned
 * separately for bounded `obsidian_read_pdf` follow-up. With `subqueries[]`, it
 * executes at most `MAX_RESEARCH_SUBQUERIES` extra searches sequentially,
 * reserves the best available unique evidence candidate per atomic
 * sub-question, then fills remaining slots with RRF. The default single-query
 * ranking path is unchanged.
 *
 * The MCP-native answer to Smart Connections' "Send to Smart Context"
 * pattern, but the bundle is plain text, so it can be pasted into a chat
 * UI as well as returned to the MCP client you connect (Claude / Cursor /
 * Codex are configuration examples, not verified clients). Saves the agent
 * from orchestrating 5 separate tool calls.
 *
 * Budget enforcement: each note's body is truncated to ~50% of remaining
 * budget so room remains for backlinks + dailies; oversize bodies get a
 * `[…truncated…]` marker. As a final defense-in-depth, the assembled bundle
 * is hard-capped at `budget_tokens × 4` chars and marked `[…budget cap
 * reached…]` if truncated. Top-3 included notes get 1-line backlink
 * summaries when `include_backlinks` is true.
 *
 * @param vault - The vault.
 * @param args - {@link ContextPackArgs}. `query` required + non-empty.
 * @param ctx - Server-side context — the SAME shape as {@link searchHybrid}'s
 *   ctx, forwarded verbatim to the inner retrieval. v3.11.6-rc.14: pre-rc.14
 *   only `ftsIndex`/`embedFile` were accepted, so a server started with
 *   `--enable-reranker` / `--use-hnsw` / `--recency-weight` / `--feedback-weight`
 *   silently packed context in PLAIN RRF order while `obsidian_search` ranked
 *   with the enabled enhancements — an "enabled but not wired" divergence
 *   (the CRL-1/M5 class). Now the full ctx flows through, so the pack's
 *   top-10 is ranked exactly like `obsidian_search` would rank it.
 * @returns A {@link ContextPackResult} with the packed bundle + meta.
 * @throws {TypeError} If a non-null `ctx.embedFile` is outside the exact `.embed.db` namespace.
 * @throws {Error} If `query` is empty / whitespace-only.
 * @example
 * ```ts
 * const pack = await contextPack(
 *   vault,
 *   {
 *     query: "How do I tune the hybrid retrieval?",
 *     subqueries: ["Which rankers contribute?", "How is the final order fused?"],
 *     budget_tokens: 3000,
 *     include_backlinks: true,
 *     recent_dailies: 3
 *   },
 *   { ftsIndex, embedFile: "/path/to/vault.embed.db" }
 * );
 * console.log(pack.bundle); // ready to paste into any chat
 * ```
 */
export async function contextPack(
  vault: Vault,
  args: ContextPackArgs,
  ctx: Parameters<typeof searchHybrid>[2]
): Promise<ContextPackResult> {
  if (ctx.embedFile !== null) assertEmbedDbFilePath(ctx.embedFile);
  await vault.ensureExists();
  if (!args.query?.trim()) throw new Error("context_pack: `query` is required");
  const budget = args.budget_tokens ?? 4000;
  const charBudget = budget * 4; // ~4 chars/token
  const includeBacklinks = args.include_backlinks !== false;
  const recentN = Math.max(0, args.recent_dailies ?? 0);

  // 1) Hybrid retrieval — top-K notes. rc.14: forward the FULL ctx (reranker/
  // hnsw/recency/feedback included) so the pack ranks like obsidian_search.
  //
  // v3.11.7-rc.4 research protocol: a distinct subqueries[] request takes the opt-in
  // coverage path. Pipelines are deliberately sequential (max 6 including the
  // original query), avoiding the cold-start fan-out amplifier fixed in rc.15.
  // The original query keeps the legacy limit=10 so its top-1 contract remains
  // directly comparable; sub-questions over-fetch to 30 so RRF has room after
  // the reserved concept slots. Absent/empty/duplicate-only subqueries stay on
  // the exact legacy call.
  const researchQueries = normalizeResearchQueries(args.query, args.subqueries ?? []);
  if (researchQueries.length > MAX_RESEARCH_SUBQUERIES + 1) {
    throw new Error("context_pack: internal subquery cap exceeded");
  }
  let searchMatches: SearchHybridHit[];
  let research: ContextPackResult["research"];
  if (researchQueries.length <= 1) {
    const search = await searchHybrid(vault, { query: args.query, folder: args.folder, limit: 10 }, ctx);
    searchMatches = search.matches;
  } else {
    const perQuery: SearchHybridHit[][] = [];
    for (const [index, query] of researchQueries.entries()) {
      const result = await searchHybrid(vault, { query, folder: args.folder, limit: index === 0 ? 10 : 30 }, ctx);
      perQuery.push(result.matches);
    }
    const selected = selectResearchEvidence(researchQueries, perQuery, 10);
    searchMatches = selected.ranked;
    research = {
      strategy: "coverage_slots_then_rrf",
      search_calls: researchQueries.length,
      queries: selected.queries,
      zero_hit_queries: selected.zero_hit_queries
    };
  }

  const sections: string[] = [`# Context for: ${args.query}\n`];
  const includedNotes: string[] = [];
  // PDF follow-up paths are metadata, not bundle body bytes, so expose every
  // bounded ranked PDF candidate even when the Markdown token budget is already
  // exhausted by the header or an earlier note.
  const skippedPdfCandidates = searchMatches.filter((match) => match.kind === "pdf").map((match) => match.path);
  let charsUsed = sections[0]?.length ?? 0;
  let notesBytes = 0;
  let backlinksBytes = 0;
  let dailiesBytes = 0;

  // 2) Pack note bodies until budget exhausted
  sections.push("## Top notes");
  for (const m of searchMatches) {
    // PDF hits share the hybrid ranker but are not Markdown notes. Feeding a
    // .pdf path to Vault.readNote() can parse binary bytes as note text rather
    // than throwing, so skipping only on error is not a safe discriminator.
    // Surface the ranked path separately and let the agent request a bounded
    // page range through obsidian_read_pdf.
    if (m.kind === "pdf") continue;
    if (charsUsed >= charBudget) break;
    try {
      const note = await vault.readNote(vault.resolveInside(m.path), undefined);
      const body = note.parsed.body.trim();
      const headerLen = m.path.length + 5;
      const remaining = charBudget - charsUsed;
      // Truncate body to fit remaining budget for THIS note (~50% of remainder
      // so we leave room for backlinks + dailies).
      const noteCap = Math.min(body.length, Math.max(500, Math.floor(remaining * 0.5)));
      const trimmed = body.length <= noteCap ? body : `${body.slice(0, noteCap)}\n\n[…truncated…]`;
      // Keep query-to-path provenance in the bounded `research` trace rather
      // than repeating potentially long query text before every note body.
      // This preserves the token budget for evidence and avoids a query-length
      // × selected-note response amplifier.
      const block = `### ${m.path}\n\n${trimmed}\n`;
      sections.push(block);
      charsUsed += block.length + headerLen;
      notesBytes += block.length;
      includedNotes.push(m.path);
    } catch {
      // skip unreadable notes
    }
  }

  // 3) 1-line backlink summaries for top-3
  if (includeBacklinks && includedNotes.length > 0 && charsUsed < charBudget) {
    sections.push("## Backlinks");
    let backlinksAdded = 0;
    for (const notePath of includedNotes.slice(0, 3)) {
      if (charsUsed >= charBudget) break;
      try {
        const links = await getBacklinks(vault, { path: notePath, limit: 5 });
        if (links.length > 0) {
          const block = `### → ${notePath}\n${links.map((l) => `- ${l.path} : ${(l.snippets[0] ?? "").slice(0, 80)}`).join("\n")}\n`;
          sections.push(block);
          charsUsed += block.length;
          backlinksBytes += block.length;
          backlinksAdded += links.length;
        }
      } catch {
        // skip
      }
    }
    if (backlinksAdded === 0) sections.pop(); // remove empty heading
  }

  // 4) Recent daily notes
  if (recentN > 0 && charsUsed < charBudget) {
    try {
      const recent = await getRecentEdits(vault, { since_minutes: 60 * 24 * 7, limit: recentN, folder: args.folder });
      const dailies = recent.filter((r) => /\d{4}-\d{2}-\d{2}/.test(r.path));
      if (dailies.length > 0) {
        sections.push(`## Recent (${dailies.length} dailies, last 7 days)`);
        for (const d of dailies) {
          if (charsUsed >= charBudget) break;
          const block = `- ${d.path} (${d.mtime})`;
          sections.push(block);
          charsUsed += block.length;
          dailiesBytes += block.length;
        }
      }
    } catch {
      // skip
    }
  }

  // v3.8.0-rc.6 R-4 — hard budget cap. The per-section checks above leave
  // small gaps (section headers like "## Top notes" aren't tracked, and
  // join("\n") overhead accumulates). Slice as defense-in-depth so the
  // returned bundle can never exceed the token budget regardless of those
  // small systematic underestimates.
  const raw = sections.join("\n");
  const bundle = raw.length > charBudget ? `${raw.slice(0, charBudget)}\n[…budget cap reached…]` : raw;
  return {
    query: args.query,
    bundle,
    estimated_tokens: Math.ceil(bundle.length / 4),
    budget_tokens: budget,
    sections: { notes: notesBytes, backlinks: backlinksBytes, dailies: dailiesBytes },
    included_notes: includedNotes,
    skipped_pdf_candidates: skippedPdfCandidates,
    ...(research ? { research } : {})
  };
}

// ─── small set / string helpers shared by find_similar / get_note_neighbors ─

/**
 * Compute the Jaccard similarity coefficient of two sets — `|A ∩ B| / |A ∪ B|`.
 *
 * Returns 0 for two empty sets (mathematically undefined; this convention
 * avoids NaN propagation in similarity score sums). Used by
 * {@link findSimilar}, {@link getNoteNeighbors}, and {@link searchHybrid}
 * for tag and co-backlink overlap computations.
 *
 * @internal
 * @param a - First set.
 * @param b - Second set.
 * @returns Similarity in `[0, 1]`. 1 means identical sets; 0 means disjoint
 *   or both empty.
 * @example
 * ```ts
 * jaccard(new Set([1, 2, 3]), new Set([2, 3, 4]));
 * // → 0.5  (intersection {2,3} over union {1,2,3,4})
 * ```
 */
export function jaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Count elements present in both sets — `|A ∩ B|`.
 *
 * Cheaper than `new Set([...a].filter((x) => b.has(x))).size` when only
 * the count is needed (no intermediate set allocation). Used by
 * {@link findSimilar} for shared-outbound overlap percentage.
 *
 * @internal
 * @param a - First set.
 * @param b - Second set.
 * @returns Non-negative integer count of common elements.
 * @example
 * ```ts
 * intersectionSize(new Set([1, 2, 3]), new Set([2, 3, 4]));
 * // → 2
 * ```
 */
export function intersectionSize<T>(a: Set<T>, b: Set<T>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n += 1;
  return n;
}

/**
 * Build the character n-gram set of a string.
 *
 * Used by {@link findSimilar} for title 3-gram Jaccard similarity. Strings
 * shorter than `n` produce a single-element set containing the string
 * itself (so a 1-char title doesn't collapse to an empty signal).
 *
 * @internal
 * @param s - Input string.
 * @param n - N-gram length (typically 3 for title matching).
 * @returns Set of character n-grams. Empty only when `s` is empty.
 * @example
 * ```ts
 * ngrams("hello", 3);
 * // → Set { "hel", "ell", "llo" }
 * ngrams("a", 3);
 * // → Set { "a" }
 * ```
 */
export function ngrams(s: string, n: number): Set<string> {
  const out = new Set<string>();
  if (s.length < n) {
    if (s) out.add(s);
    return out;
  }
  for (let i = 0; i <= s.length - n; i++) out.add(s.slice(i, i + n));
  return out;
}

// Per-entries-array memo for the lookup indices findBestMatch needs. Keyed by
// the entries array reference so a fresh listMarkdown() result rebuilds the
// indices, but a hot loop calling findBestMatch repeatedly with the same
// `entries` argument shares one index. Closes the v1.2 bench finding that
// findBestMatch was the dominant cost in find_similar / get_note_neighbors /
// vault_stats / rename_note at 10k vaults (~2-3s p50 → ~50-200ms post-fix).
interface EntryIndex {
  byBasename: Map<string, FileEntry[]>;
  byRelPath: Map<string, FileEntry>;
  // v3.10.0-rc.72 (post-rc.70 re-sweep, DoS) — `/`-aligned path SUFFIX → first entry, for the
  // path-qualified `endsWith` fallback in findBestMatch. Keyed by foldKey(relPath) tails starting
  // at each internal `/` (segment index ≥ 1; the full path is the byRelPath case, not a `/…`
  // suffix). First-wins in `entries` order to preserve the old linear scan's result exactly.
  bySuffix: Map<string, FileEntry>;
}
const entryIndexCache = new WeakMap<FileEntry[], EntryIndex>();

/**
 * Build (or fetch from per-`entries`-array cache) the basename / relPath
 * lookup indices that `findBestMatch` needs.
 *
 * Cached via `WeakMap<FileEntry[], EntryIndex>` keyed by the entries array
 * reference: a fresh `listMarkdown()` result rebuilds the indices, but a
 * hot loop calling `findBestMatch` repeatedly with the same `entries`
 * argument shares one index. Closes the v1.2 bench finding that
 * `findBestMatch` was the dominant cost on 10k-note vaults
 * (~2-3s p50 → ~50-200ms post-fix).
 *
 * @internal
 * @param entries - File-entry array from `vault.listMarkdown()`.
 * @returns `{ byBasename, byRelPath }` — basename → entries (multi-value
 *   on collisions); relPath → entry (unique).
 */
/**
 * v3.10.0-rc.43 (G1) — canonical lookup key for wikilink/find_path resolution:
 * strip `.md`, Unicode-normalize to NFC, then case-fold. Both the index keys (built
 * here) and every query (in findBestMatch) MUST go through this, otherwise a `[[café]]`
 * link typed NFC never resolves to a `café.md` file whose name the filesystem returns in
 * the decomposed (NFD) form — `"café"` (NFC) !== `"café"` (NFD) even after toLowerCase().
 * @internal
 */
function foldKey(s: string): string {
  return foldName(stripMd(s));
}

export function indexFor(entries: FileEntry[]): EntryIndex {
  const cached = entryIndexCache.get(entries);
  if (cached) return cached;
  const byBasename = new Map<string, FileEntry[]>();
  const byRelPath = new Map<string, FileEntry>();
  const bySuffix = new Map<string, FileEntry>();
  for (const e of entries) {
    const key = foldKey(e.basename);
    const slot = byBasename.get(key);
    if (slot) slot.push(e);
    else byBasename.set(key, [e]);
    const relKey = foldKey(e.relPath);
    byRelPath.set(relKey, e);
    // v3.10.0-rc.72 — index every `/`-aligned tail (segment index ≥ 1) so the path-qualified
    // `endsWith("/" + target)` fallback in findBestMatch is O(1) instead of an O(N) per-call scan
    // (the rc.67 validateNoteProposal amplifier sibling: K path-qualified broken links × N vault).
    // first-wins (don't overwrite) mirrors the old `for (const e of entries) … return e` order.
    const segs = relKey.split("/");
    for (let i = 1; i < segs.length; i++) {
      const suffix = segs.slice(i).join("/");
      if (!bySuffix.has(suffix)) bySuffix.set(suffix, e);
    }
  }
  const idx: EntryIndex = { byBasename, byRelPath, bySuffix };
  entryIndexCache.set(entries, idx);
  return idx;
}

/**
 * Resolve a wikilink target string to a concrete vault entry — the
 * Obsidian-style fuzzy matcher used by every link-traversal tool.
 *
 * Resolution priority:
 * 1. Relative paths (`./`, `../`) → resolve via `path.posix.normalize`
 *    against `fromNote`'s directory.
 * 2. Exact basename match. On collision, prefer the entry in `fromNote`'s
 *    directory; otherwise return the first.
 * 3. Path-qualified target → exact-relPath match, then `endsWith` fallback.
 *
 * Matches Obsidian's client-side link resolution closely enough that
 * agents and the desktop app agree on what `[[Target]]` points at.
 *
 * @internal
 * @param entries - File-entry array from `vault.listMarkdown()`.
 * @param target - Link target string (with or without `.md`).
 * @param fromNote - Source note's vault-relative path (biases resolution
 *   toward same folder; required for `./` / `../`).
 * @returns The resolved `FileEntry`, or null if no match.
 * @example
 * ```ts
 * const entries = await vault.listMarkdown();
 * findBestMatch(entries, "Foo");              // bare basename
 * findBestMatch(entries, "Sub/Foo", "X.md");  // path-qualified
 * findBestMatch(entries, "./Sibling", "Sub/X.md");  // relative
 * ```
 */
export function findBestMatch(entries: FileEntry[], target: string, fromNote?: string): FileEntry | null {
  const idx = indexFor(entries);

  if (target.startsWith("./") || target.startsWith("../") || target.includes("/../")) {
    if (fromNote) {
      const fromDir = path.dirname(fromNote);
      const joined = path.posix.normalize(path.posix.join(fromDir.split(path.sep).join("/"), target));
      const lower = foldKey(joined);
      const rel = idx.byRelPath.get(lower);
      if (rel) return rel;
    }
  }
  const norm = foldKey(target);
  const exact = idx.byBasename.get(norm) ?? [];
  if (exact.length === 1) return exact[0] ?? null;
  if (exact.length > 1 && fromNote) {
    const fromDir = path.dirname(fromNote);
    const sameDir = exact.find((e) => path.dirname(e.relPath) === fromDir);
    if (sameDir) return sameDir;
  }
  if (exact.length > 0) return exact[0] ?? null;
  if (target.includes("/")) {
    const lower = foldKey(target);
    const path1 = idx.byRelPath.get(lower);
    if (path1) return path1;
    // v3.10.0-rc.72 (post-rc.70 re-sweep, DoS) — path-qualified `endsWith` match via the O(1)
    // `bySuffix` index (was an O(N) `for (const e of entries)` scan per call). bySuffix keys are
    // `/`-aligned tails at segment index ≥ 1, so a hit is exactly the old `relPath.endsWith("/" +
    // lower)` (first-wins in entries order). Closes the rc.67 validateNoteProposal amplifier
    // sibling: a body of K distinct path-qualified broken `[[a/X]]` links no longer pays O(K × N).
    const sfx = idx.bySuffix.get(lower);
    if (sfx) return sfx;
  }
  return null;
}

/**
 * Strip a trailing `.md` extension (case-insensitive) from a filename or
 * basename.
 *
 * @internal
 * @param name - Filename or basename.
 * @returns The input with any trailing `.md` removed.
 * @example
 * ```ts
 * stripMd("Foo.md");   // → "Foo"
 * stripMd("Foo.MD");   // → "Foo"
 * stripMd("Foo.canvas"); // → "Foo.canvas" (only .md is stripped)
 * ```
 */
export function stripMd(name: string): string {
  return name.replace(/\.md$/i, "");
}

/**
 * Normalize a tag for comparison — strip leading `#` characters and
 * lowercase the rest.
 *
 * Used everywhere the toolkit compares tags ({@link listNotes},
 * {@link listTags}, {@link findSimilar}) to keep `#Draft` / `Draft` /
 * `#draft` / `DRAFT` all hashing to the same key.
 *
 * @internal
 * @param t - Tag string (with or without leading `#`).
 * @returns Lowercased, `#`-stripped tag.
 * @example
 * ```ts
 * normalizeTag("#Draft");   // → "draft"
 * normalizeTag("DRAFT");    // → "draft"
 * normalizeTag("##Idea");   // → "idea"
 * ```
 */
export function normalizeTag(t: string): string {
  // v3.11.0-rc.9 (L-TAG-1) — route through foldTag (strip `#` + NFC + lowercase)
  // so an NFD-on-disk accented tag matches its NFC query form (the rc.46 NFC
  // name-fold class, generalized to the tag identity surface).
  return foldTag(t);
}
