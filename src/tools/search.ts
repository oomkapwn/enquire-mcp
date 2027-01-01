import { createHash } from "node:crypto";
import * as path from "node:path";
import type {
  EmbedDbGenerationIdentity,
  EmbedReceiptReader,
  EmbedReceiptSearchHit,
  EmbedSourceReceipt
} from "../embed-db.js";
import type { FtsIndex, FtsSearchHit, FtsSourceReceipt } from "../fts5.js";
import { foldName, foldTag, lookupFoldedKey, nfcLower } from "../name-fold.js";
import { assertEmbedDbFilePath } from "../persistence-path.js";
import { computeStaleness, recencyScore } from "../staleness.js";
import type { FileEntry, Vault } from "../vault.js";
import { assertWatcherActivationGuardClear } from "../watcher-activation-guard.js";
import { foldForMatch, splitLines, stripTrailingSlashes } from "../wildcard-match.js";
import { listExactScanEntries } from "./limits.js";
import { findBestMatch, intersectionSize, jaccard, ngrams, stripMd } from "./meta.js";
import { resolveTarget } from "./write.js";

/**
 * Token-matching mode for {@link searchText}.
 *
 * - `"all"` — every whitespace-separated token must occur in the note (AND).
 * - `"any"` — at least one token must occur (OR).
 * - `"phrase"` — the raw query string must occur as a contiguous substring.
 */
export type SearchMode = "all" | "any" | "phrase";

/**
 * A single hit from {@link searchText}.
 *
 * Hits expose the surrounding snippet and the 1-based line where the first
 * matched token landed so the agent can scroll a UI directly to the relevant
 * passage. `score` is the total per-token occurrence count (higher = more
 * matches), not normalized — compare scores within the same response only.
 */
export interface SearchHit {
  /** Vault-relative path of the matching note (e.g. `"Reference/Foo.md"`). */
  path: string;
  /** ~120-char excerpt centered on the first matched token, with `…` truncation. */
  snippet: string;
  /** Total overlapping occurrences of all matched tokens. Sort key (desc). */
  score: number;
  /** 1-based line number where the first match starts. `0` when no match. */
  line: number;
  /** Original-case tokens that matched (subset of the query tokens). */
  matched_terms: string[];
}

/**
 * Envelope returned by {@link searchText}.
 *
 * Includes `scanned_notes` for observability — agents can detect when an
 * empty `matches[]` is "I searched 4000 notes and nothing matched" vs. "the
 * `folder` filter excluded everything".
 */
export interface SearchResponse {
  /** Echo of the input query (untouched). */
  query: string;
  /** Mode that was actually used (after `args.mode ?? "all"` defaulting). */
  mode: SearchMode;
  /** Total markdown notes considered (post-`folder`-filter, pre-match). */
  scanned_notes: number;
  /** Sorted by `score` desc, truncated to `args.limit ?? 25`. */
  matches: SearchHit[];
}

interface FoldedPatternMatches {
  counts: number[];
  firstStarts: number[];
}

interface FoldedMatcherNode {
  next: Map<string, number>;
  fail: number;
  visits: number;
  firstEnd: number;
}

/**
 * Match every folded query pattern in one pass over a folded note body.
 *
 * The trie/failure automaton records only the reached state per haystack code
 * unit. A reverse failure-tree accumulation then derives occurrence counts and
 * the earliest end position for every terminal pattern. This keeps work at
 * `O(body + total query length)` even for thousands of query tokens; duplicate
 * tokens reuse one terminal and retain their historical duplicate score weight.
 * Occurrences overlap, which is the conventional substring-frequency meaning.
 */
function matchFoldedPatterns(folded: string, patterns: readonly string[]): FoldedPatternMatches {
  const nodes: FoldedMatcherNode[] = [{ next: new Map(), fail: 0, visits: 0, firstEnd: -1 }];
  const terminalByPattern = new Map<string, number>();
  const terminalForInput: number[] = [];

  for (const pattern of patterns) {
    if (pattern.length === 0) {
      terminalForInput.push(-1);
      continue;
    }
    const known = terminalByPattern.get(pattern);
    if (known !== undefined) {
      terminalForInput.push(known);
      continue;
    }
    let state = 0;
    for (let index = 0; index < pattern.length; index++) {
      const unit = pattern[index];
      if (unit === undefined) continue;
      let next = nodes[state]?.next.get(unit);
      if (next === undefined) {
        next = nodes.length;
        nodes[state]?.next.set(unit, next);
        nodes.push({ next: new Map(), fail: 0, visits: 0, firstEnd: -1 });
      }
      state = next;
    }
    terminalByPattern.set(pattern, state);
    terminalForInput.push(state);
  }

  const breadthFirst: number[] = [];
  const queue: number[] = [];
  for (const child of nodes[0]?.next.values() ?? []) queue.push(child);
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head];
    if (state === undefined) continue;
    breadthFirst.push(state);
    const node = nodes[state];
    if (!node) continue;
    for (const [unit, child] of node.next) {
      let fallback = node.fail;
      while (fallback !== 0 && nodes[fallback]?.next.get(unit) === undefined) {
        fallback = nodes[fallback]?.fail ?? 0;
      }
      const fallbackChild = nodes[fallback]?.next.get(unit);
      const childNode = nodes[child];
      if (childNode) childNode.fail = fallbackChild ?? 0;
      queue.push(child);
    }
  }

  let state = 0;
  for (let index = 0; index < folded.length; index++) {
    const unit = folded[index];
    if (unit === undefined) continue;
    while (state !== 0 && nodes[state]?.next.get(unit) === undefined) {
      state = nodes[state]?.fail ?? 0;
    }
    state = nodes[state]?.next.get(unit) ?? 0;
    const node = nodes[state];
    if (!node) continue;
    node.visits += 1;
    if (node.firstEnd === -1) node.firstEnd = index;
  }

  for (let index = breadthFirst.length - 1; index >= 0; index--) {
    const stateIndex = breadthFirst[index];
    if (stateIndex === undefined) continue;
    const node = nodes[stateIndex];
    if (!node) continue;
    const failure = nodes[node.fail];
    if (!failure) continue;
    failure.visits += node.visits;
    if (node.firstEnd !== -1 && (failure.firstEnd === -1 || node.firstEnd < failure.firstEnd)) {
      failure.firstEnd = node.firstEnd;
    }
  }

  const counts: number[] = [];
  const firstStarts: number[] = [];
  for (let index = 0; index < patterns.length; index++) {
    const pattern = patterns[index] ?? "";
    const terminal = terminalForInput[index] ?? -1;
    const node = terminal >= 0 ? nodes[terminal] : undefined;
    counts.push(node?.visits ?? 0);
    firstStarts.push(node?.firstEnd === undefined || node.firstEnd < 0 ? -1 : node.firstEnd - pattern.length + 1);
  }
  return { counts, firstStarts };
}

/**
 * Substring-grep search over the vault: scans every `.md` body for token
 * occurrences in `all` / `any` / `phrase` mode and ranks by overlapping
 * occurrence count. All query tokens share one failure-automaton body pass.
 *
 * This is the simplest retrieval primitive — no index, no embeddings, no
 * native deps. Useful when the agent already knows specific keywords; for
 * frequency-weighted exact-token ranking use {@link semanticSearch}. Conceptual
 * recall requires the embedding signal available through {@link searchHybrid}.
 * Read concurrency is bounded to 16 to avoid blowing the fd limit on large
 * vaults. Tokenization is whitespace-split + lowercased; case-insensitive.
 *
 * @param vault - The vault to search.
 * @param args - Search arguments. `query` is required and must be non-empty.
 *   `folder` restricts the scan to a subdirectory (vault-relative).
 *   `limit` caps results (default 25). `mode` defaults to `"all"`.
 * @returns A {@link SearchResponse} with sorted `matches` and a
 *   `scanned_notes` observability count.
 * @throws {Error} If `query` is empty / whitespace-only.
 * @throws {VaultPathError} If `folder` resolves outside the vault root.
 * @example
 * ```ts
 * const result = await searchText(vault, {
 *   query: "RAG retrieval",
 *   folder: "Reference",
 *   mode: "all",
 *   limit: 10
 * });
 * for (const hit of result.matches) {
 *   console.log(`${hit.path}:${hit.line} — ${hit.snippet}`);
 * }
 * ```
 */
export async function searchText(
  vault: Vault,
  args: { query: string; folder?: string; limit?: number; mode?: SearchMode }
): Promise<SearchResponse> {
  await vault.ensureExists();
  const limit = args.limit ?? 25;
  const mode: SearchMode = args.mode ?? "all";
  const q = args.query;
  if (!q.trim()) throw new Error("query must not be empty");
  if (q.length > 4096) throw new Error("query must not exceed 4096 UTF-16 code units");

  // Tokenize on whitespace for "all" / "any". Phrase mode keeps the raw query.
  const tokens = mode === "phrase" ? [q] : q.trim().split(/\s+/);
  // v3.11.1-rc.2 — fold the needle PER CODE POINT (foldForMatch), NOT whole-string
  // `.toLowerCase()`: the haystack below is folded per code point by `foldWithMap`, and a
  // whole-string fold applies Greek word-final sigma (`"ΟΔΟΣ"`→`"οδος"`, final `ς`) while the
  // haystack folds to medial `σ` → `indexOf` returns -1 and the note is SILENTLY DROPPED
  // (tokenScore 0 → return null). Unlike the semanticSearch snippet sibling (cosmetic), here
  // `indexOf` is the SOLE matcher, so the asymmetry is a recall miss, not just mis-centring.
  const lowerTokens = tokens.map((t) => foldForMatch(t));

  // v3.11.0-rc.11 (rc.9-audit L2, defense-in-depth) — cap the whole-vault scan
  // (parity with findSimilar/validateNoteProposal). This tool is gated behind
  // --diagnostic-search-tools, but a bounded scan keeps a pathological vault from
  // a sustained per-note read+tokenize amplifier on serve-http.
  const entries = await listExactScanEntries(vault, args.folder, "obsidian_search_text");

  // Parallel file reads — was sequential, slow on large vaults. Chunk to
  // bound concurrency (avoid blowing the open-fd limit on huge vaults).
  const CHUNK = 16;
  const matches: SearchHit[] = [];
  for (let i = 0; i < entries.length; i += CHUNK) {
    const chunk = entries.slice(i, i + CHUNK);
    const results = await Promise.all(
      chunk.map(async (e) => {
        const { content } = await vault.readNote(e.absPath, e.mtimeMs);
        // rc.21 — fold with an offset map so `firstHit` maps back to the ORIGINAL
        // string before slicing (a length-expanding fold char would drift the offset).
        const { folded: lower, map: foldMap } = foldWithMap(content);
        let totalScore = 0;
        let firstHit = -1;
        let firstHitLen = 0;
        const matched: string[] = [];
        const patternMatches = matchFoldedPatterns(lower, lowerTokens);
        for (let t = 0; t < lowerTokens.length; t++) {
          const lowerT = lowerTokens[t];
          if (lowerT === undefined || lowerT === "") continue;
          const tokenScore = patternMatches.counts[t] ?? 0;
          const idx = patternMatches.firstStarts[t] ?? -1;
          if (idx >= 0 && (firstHit === -1 || idx < firstHit)) {
            firstHit = idx;
            firstHitLen = lowerT.length;
          }
          if (tokenScore > 0) {
            totalScore += tokenScore;
            matched.push(tokens[t] ?? lowerT);
          }
        }
        // Mode policy: "all" requires every token to match; "any" requires at
        // least one; "phrase" requires the raw query (single token).
        if (mode === "all" && matched.length !== lowerTokens.filter(Boolean).length) return null;
        if (totalScore === 0) return null;
        const origHit = firstHit >= 0 ? (foldMap[firstHit] ?? firstHit) : firstHit;
        const { snippet, line } = sliceSnippet(content, origHit, firstHitLen);
        const hit: SearchHit = {
          path: e.relPath,
          snippet,
          score: totalScore,
          line,
          matched_terms: matched
        };
        return hit;
      })
    );
    for (const r of results) if (r) matches.push(r);
  }
  matches.sort((a, b) => b.score - a.score);
  return {
    query: q,
    mode,
    scanned_notes: entries.length,
    matches: matches.slice(0, limit)
  };
}

// ─── obsidian_find_similar (v0.13 lexical-hybrid similarity) ─────────────────
// Given a note, rank other notes in the vault by how related they are. This is
// hybrid retrieval done with vault-native signals — no embeddings, no model
// download, no native dep — just the same structural metadata an Obsidian user
// already curates: tags, headings, link graph, and word overlap.
//
// Score = weighted sum of four signals, all in [0,1]:
//   • tag_jaccard       — |A.tags ∩ B.tags| / |A.tags ∪ B.tags|         (×3.0)
//   • title_3gram       — character 3-gram Jaccard of basenames         (×1.5)
//   • shared_outbound   — % of A's outbound links also in B's outbound  (×2.0)
//   • co_backlink       — % of X with X→A AND X→B (over union)          (×2.0)
//
// Body cosine isn't included: at vault scale (~5k notes × ~5KB each) a full
// TF-IDF pass is OK, but the structural signals above already converge on the
// notes a human would call "related" without paying that cost on every call.

/**
 * One row of the {@link findSimilar} response. Exposes the per-signal
 * breakdown so the agent can explain *why* a note is considered similar.
 */
export interface SimilarNote {
  /** Vault-relative path of the candidate. */
  path: string;
  /** `.md`-stripped basename for display. */
  title: string;
  /** Composite weighted score in approximately `[0, 8.5]`. Sort key (desc). */
  score: number;
  /** Per-signal contributions in `[0, 1]` before weighting. */
  signals: {
    tag_jaccard: number;
    title_3gram: number;
    shared_outbound: number;
    co_backlink: number;
  };
  /** Tags shared between the target and this candidate (lowercased, sorted). */
  shared_tags: string[];
  /** ISO-8601 modification time of the candidate note. */
  mtime: string;
  /** v3.10 — whole days since `mtime` (freshness signal; never negative). */
  age_days: number;
  /** v3.10 — `true` when older than the default stale threshold (365d). */
  stale: boolean;
}

/**
 * Lexical-hybrid similarity over vault-native signals — finds notes related
 * to the target without any embeddings.
 *
 * Combines four structural signals: tag Jaccard (×3.0), title character
 * 3-gram Jaccard (×1.5), shared-outbound link overlap (×2.0), and co-backlink
 * Jaccard (×2.0). Tag overlap dominates by design — that's the strongest
 * "this is the same topic" signal a human would use. Skips body cosine on
 * purpose: structural signals converge fast at vault scale (5k × 5KB) without
 * a full TF-IDF pass per call.
 *
 * Use this when the agent has *one specific note* and wants neighbors. For
 * "find notes about <topic>" use {@link searchHybrid} or {@link semanticSearch}.
 *
 * @param vault - The vault to search.
 * @param args - One of `path` or `title` is required to identify the target.
 *   `limit` defaults to 10. `min_score` (default 0.05) prunes weak matches.
 * @returns Sorted `SimilarNote[]` (desc by `score`), capped at `limit`.
 *   Empty array if the target was excluded by `--exclude-glob`.
 * @throws {Error} If neither `path` nor `title` is provided, or the target
 *   cannot be resolved.
 * @example
 * ```ts
 * const related = await findSimilar(vault, {
 *   path: "Reference/Hybrid Retrieval.md",
 *   limit: 5
 * });
 * for (const n of related) {
 *   console.log(n.path, n.score, n.signals);
 * }
 * ```
 */
export async function findSimilar(
  vault: Vault,
  args: { path?: string; title?: string; limit?: number; min_score?: number }
): Promise<SimilarNote[]> {
  await vault.ensureExists();
  const limit = args.limit ?? 10;
  const minScore = args.min_score ?? 0.05;
  const target = await resolveTarget(vault, args);
  // findSimilar builds a vault-sized `metas` + `inboundFor` graph. Discovery
  // is bounded inside the walker and must be complete: accepting an arbitrary
  // prefix would make both similarity and graph authority path-order dependent.
  const entries = await listExactScanEntries(vault, undefined, "obsidian_find_similar");

  // Pre-extract metadata for all notes including the target.
  type NoteMeta = {
    entry: FileEntry;
    tags: Set<string>;
    title3grams: Set<string>;
    outbound: Set<string>; // resolved relPaths this note links to
  };
  const metas = new Map<string, NoteMeta>();
  for (const e of entries) {
    const { parsed } = await vault.readNote(e.absPath, e.mtimeMs);
    const tags = new Set(parsed.tags.map((t) => foldTag(t)));
    const title3grams = ngrams(foldName(stripMd(e.basename)), 3);
    const outbound = new Set<string>();
    for (const link of parsed.wikilinks) {
      const m = findBestMatch(entries, link.target, e.relPath);
      if (m) outbound.add(m.relPath);
    }
    metas.set(e.relPath, { entry: e, tags, title3grams, outbound });
  }

  const targetMeta = metas.get(target.relPath);
  if (!targetMeta) {
    // The target was found by resolveTarget but may have been excluded from
    // listMarkdown by --exclude-glob. Treat as zero results rather than crash.
    return [];
  }

  // For co-backlink: build "who links to X?" for everyone we care about
  // (target + all candidates). Single pass over outbound sets.
  const inboundFor = new Map<string, Set<string>>();
  for (const [from, m] of metas) {
    for (const to of m.outbound) {
      const set = inboundFor.get(to) ?? new Set();
      set.add(from);
      inboundFor.set(to, set);
    }
  }
  const targetInbound = inboundFor.get(target.relPath) ?? new Set();

  const now = Date.now(); // v3.10 — one staleness reference for all hits in this response
  const out: SimilarNote[] = [];
  for (const [relPath, m] of metas) {
    if (relPath === target.relPath) continue;
    const tagJ = jaccard(targetMeta.tags, m.tags);
    const titleJ = jaccard(targetMeta.title3grams, m.title3grams);
    const candInbound = inboundFor.get(relPath) ?? new Set();
    // shared_outbound: how much of A's outbound is also in B's
    const sharedOut =
      targetMeta.outbound.size === 0 ? 0 : intersectionSize(targetMeta.outbound, m.outbound) / targetMeta.outbound.size;
    // co_backlink: how many notes link to both target and candidate, over union
    const coBack = jaccard(targetInbound, candInbound);

    const score = 3.0 * tagJ + 1.5 * titleJ + 2.0 * sharedOut + 2.0 * coBack;
    if (score < minScore) continue;

    const shared: string[] = [];
    for (const t of targetMeta.tags) if (m.tags.has(t)) shared.push(t);
    shared.sort();

    out.push({
      path: m.entry.relPath,
      title: stripMd(m.entry.basename),
      score: Math.round(score * 10000) / 10000,
      signals: {
        tag_jaccard: Math.round(tagJ * 10000) / 10000,
        title_3gram: Math.round(titleJ * 10000) / 10000,
        shared_outbound: Math.round(sharedOut * 10000) / 10000,
        co_backlink: Math.round(coBack * 10000) / 10000
      },
      shared_tags: shared,
      mtime: new Date(m.entry.mtimeMs).toISOString(),
      ...computeStaleness(m.entry.mtimeMs, now)
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

// ─── obsidian_semantic_search (v1.8 TF-IDF cosine retrieval) ────────────────
// Pure-JS lexical TF-IDF search: tokenize + TF-IDF + L2-normalize each note's
// body, then rank notes by exact token overlap with the query vector. This is
// model-free lexical weighting, not synonym, paraphrase, or cross-language
// retrieval; those require the embeddings path.

interface DocVector {
  relPath: string;
  basename: string;
  mtimeMs: number;
  /** Opaque full-filesystem generation captured before and after the build. */
  sourceRevision: string;
  /** SHA-256 of the exact source bytes used to build this vector. */
  contentDigest: string;
  /** Sparse term-frequency-IDF vector. Map<term, weight>. L2-normalized. */
  weights: Map<string, number>;
}

interface TfidfIndex {
  docs: DocVector[];
  idf: Map<string, number>;
  entriesRef: FileEntry[];
  retainedTermEntries: number;
}

/** Resource dimensions reported by {@link TfidfCapacityError}. */
export type TfidfCapacityDimension =
  | "documents"
  | "visited_entries"
  | "listing_incomplete"
  | "document_bytes"
  | "aggregate_bytes"
  | "document_tokens"
  | "aggregate_tokens"
  | "document_distinct_terms"
  | "aggregate_distinct_terms"
  | "aggregate_term_entries"
  | "cache_scopes"
  | "in_flight_builds";

/** Explicit resource envelope for one scoped TF-IDF corpus build. */
export interface TfidfBuildLimits {
  /** Maximum Markdown documents admitted to one corpus. */
  maxDocuments: number;
  /** Maximum directory entries inspected while discovering that corpus. */
  maxVisitedEntries: number;
  /** Maximum UTF-8 source bytes accepted from one document. */
  maxDocumentBytes: number;
  /** Maximum UTF-8 source bytes read across the corpus. */
  maxAggregateBytes: number;
  /** Maximum emitted tokens accepted from one document. */
  maxTokensPerDocument: number;
  /** Maximum emitted tokens accepted across the corpus. */
  maxAggregateTokens: number;
  /** Maximum unique terms accepted from one document. */
  maxDistinctTermsPerDocument: number;
  /** Maximum vocabulary size accepted across the corpus. */
  maxAggregateDistinctTerms: number;
  /** Maximum sum of per-document unique-term entries retained in sparse maps. */
  maxAggregateTermEntries: number;
}

/** Default fail-closed resource envelope for one TF-IDF corpus generation. */
export const DEFAULT_TFIDF_BUILD_LIMITS: Readonly<TfidfBuildLimits> = Object.freeze({
  maxDocuments: 50_000,
  maxVisitedEntries: 250_000,
  maxDocumentBytes: 5 * 1024 * 1024,
  maxAggregateBytes: 256 * 1024 * 1024,
  maxTokensPerDocument: 250_000,
  maxAggregateTokens: 10_000_000,
  maxDistinctTermsPerDocument: 100_000,
  maxAggregateDistinctTerms: 500_000,
  maxAggregateTermEntries: 2_000_000
});

/** Typed, fail-closed refusal when a TF-IDF corpus exceeds its resource envelope. */
export class TfidfCapacityError extends Error {
  /** Stable machine-readable refusal code. */
  readonly code = "TFIDF_CAPACITY_EXCEEDED";

  /**
   * @param dimension - Resource dimension that exceeded its configured limit.
   * @param observed - First observed value outside the envelope.
   * @param limit - Configured inclusive maximum.
   */
  constructor(
    readonly dimension: TfidfCapacityDimension,
    readonly observed: number,
    readonly limit: number
  ) {
    super(`TF-IDF capacity exceeded for ${dimension}: ${observed} > ${limit}`);
    this.name = "TfidfCapacityError";
  }
}

/** Typed refusal when the corpus changes while one index generation is built. */
export class TfidfGenerationChangedError extends Error {
  /** Stable machine-readable refusal code. */
  readonly code = "TFIDF_GENERATION_CHANGED";

  /** Construct a generation-race refusal. */
  constructor() {
    super("TF-IDF corpus changed while the index generation was being built; retry the search");
    this.name = "TfidfGenerationChangedError";
  }
}

const tfidfCache = new WeakMap<Vault, Map<string, TfidfIndex>>();
/** Maximum completed or concurrent folder/limit namespaces retained per Vault. */
const MAX_TFIDF_CACHE_SCOPES = 4;
/** Cross-scope cache totals never retain more than one maximum-size corpus. */
const MAX_TFIDF_CACHED_DOCUMENTS = DEFAULT_TFIDF_BUILD_LIMITS.maxDocuments;
const MAX_TFIDF_CACHED_TERM_ENTRIES = DEFAULT_TFIDF_BUILD_LIMITS.maxAggregateTermEntries;
/** Bound overlapping invalidated builds even when they share one scope key. */
const MAX_TFIDF_IN_FLIGHT_BUILDS = 4;
const tfidfInFlightBuilds = new WeakMap<Vault, number>();
// v3.11.6-rc.15 (audit H-1) — single-flight: a corpus build in flight for a given
// Vault + corpus snapshot, so concurrent cold callers share ONE build instead of
// each running the whole read+tokenize scan. Keyed by Vault (WeakMap → GC'd with it).
const tfidfPending = new WeakMap<Vault, Map<string, Promise<TfidfIndex>>>();

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "for",
  "from",
  "has",
  "have",
  "if",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "will",
  "with",
  "i",
  "you",
  "we",
  "they",
  "he",
  "she",
  "not",
  "no",
  "do",
  "does",
  "did",
  "had",
  "been",
  "being",
  "so",
  "than",
  "then",
  "there",
  "their",
  "them",
  "these",
  "those",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "how"
]);

// v2.1.0: detect Chinese / Japanese / Thai / Khmer / Lao via script ranges.
// These languages don't use spaces between words, so the Unicode-regex
// tokenizer falls back to character-level (or huge multi-word tokens),
// which tanks BM25 + TF-IDF precision. Intl.Segmenter (Node 16+ ICU)
// gives word-break per language. Detection is per-document, branching the
// tokenizer.
const CJK_OR_THAI_RANGES = /[぀-ヿ㐀-䶿一-鿿가-힯฀-๿ༀ-࿿ក-៿]/;

/**
 * Unicode-aware tokenizer used by the TF-IDF index and {@link semanticSearch}.
 *
 * For Latin / Cyrillic / Greek / Arabic / Hebrew etc., matches `\p{L}\p{N}`
 * runs (length 2–40, stop-word filtered). For CJK / Thai / Khmer / Lao
 * (no-whitespace scripts), uses `Intl.Segmenter` with `granularity: "word"`
 * to get real word boundaries — without this, a sentence like
 * "認可サーバーがアクセストークン" becomes a single 12-char token that the
 * length filter would drop, gutting non-Latin TF-IDF precision.
 *
 * @internal
 * @param text - Raw text to tokenize. Will be lowercased.
 * @returns A flat array of tokens in document order. May contain duplicates
 *   (TF is computed downstream).
 * @example
 * ```ts
 * tokenizeForTfidf("Hybrid RAG retrieval");
 * // → ["hybrid", "rag", "retrieval"]
 * tokenizeForTfidf("認可サーバーがアクセストークン");
 * // → ["認可", "サーバー", "アクセス", "トークン"]
 * ```
 */
export function tokenizeForTfidf(text: string): string[] {
  return Array.from(iterateTfidfTokens(text));
}

/** Yield normalized TF-IDF tokens without retaining a duplicate token array. */
function* iterateTfidfTokens(text: string): Generator<string, void, undefined> {
  // v1.11.1: Unicode-aware tokenizer. The previous ASCII-only regex
  // (`/[a-z0-9][a-z0-9_-]*/g`) silently dropped Cyrillic, Greek, CJK,
  // Hebrew, Arabic, and any non-Latin content from the TF-IDF index.
  // `\p{L}` matches any Unicode letter; `\p{N}` matches any Unicode number.
  //
  // v2.1.0: when the text contains CJK / Thai / Khmer / Lao chars (no-
  // whitespace scripts), use Intl.Segmenter for proper word-break first,
  // then run the Unicode regex per-segment. This produces real word tokens
  // instead of "認可サーバーがアクセストークン" as a single 12-char token
  // that the length filter would drop.
  // v3.11.0-rc.10 (M1 LOW sibling) — NFC-normalize before lowercasing so the TF-IDF
  // tokenizer is symmetric across Unicode forms: an NFD-on-disk body and an NFC query
  // (or vice versa) tokenize identically (`café`-NFD → `café`-NFC) instead of the body
  // tokenizing to `cafe` and the query to `café`. This tokenizer serves BOTH the indexed
  // body and the query, so normalizing here closes the asymmetry at a single point.
  const lower = text.normalize("NFC").toLowerCase();
  if (CJK_OR_THAI_RANGES.test(lower) && typeof Intl !== "undefined" && typeof Intl.Segmenter !== "undefined") {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
    for (const seg of segmenter.segment(lower)) {
      if (!seg.isWordLike) continue;
      const t = seg.segment;
      if (t.length < 1) continue;
      if (t.length > 40) continue;
      if (STOP_WORDS.has(t)) continue;
      yield t;
    }
    return;
  }
  for (const m of lower.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu)) {
    const t = m[0];
    if (t.length < 2) continue;
    if (t.length > 40) continue;
    if (STOP_WORDS.has(t)) continue;
    yield t;
  }
}

/**
 * Build (or fetch from per-vault cache) the L2-normalized TF-IDF index over a
 * bounded Markdown corpus. When `folder` is supplied, discovery and IDF are
 * both scoped to that subtree; a folder search never builds the global corpus.
 *
 * Uses smoothed IDF (`ln(1 + N / (1 + df))`) which keeps every-doc terms
 * non-zero and tames inflation on small vaults. Cache invalidates on
 * Cache identity uses each production listing's opaque full-file generation
 * receipt rather than mtime alone. Every build also binds the exact source
 * bytes with SHA-256 and validates that the listing did not change while the
 * corpus was being read.
 *
 * @internal
 * @param vault - The vault whose corpus to index.
 * @param folder - Optional vault-relative subtree. IDF is scoped to it.
 * @param limitOverrides - Optional lower resource envelope, primarily
 *   useful for bounded embedding and causal tests.
 * @returns `{ docs, idf, entriesRef }` — `docs` are L2-normalized sparse
 *   vectors keyed by relPath; `idf` maps term → smoothed IDF weight;
 *   `entriesRef` is the `FileEntry` snapshot used for cache validation.
 * @throws {TfidfCapacityError} If discovery or tokenization exceeds a limit.
 * @throws {TfidfGenerationChangedError} If the corpus changes during build.
 * @example
 * ```ts
 * const { docs, idf } = await buildTfidfIndex(vault);
 * console.log(`${docs.length} docs, ${idf.size} unique terms`);
 * ```
 */
export async function buildTfidfIndex(
  vault: Vault,
  folder?: string,
  limitOverrides: Partial<TfidfBuildLimits> = {}
): Promise<TfidfIndex> {
  const limits = resolveTfidfBuildLimits(limitOverrides);
  const cacheKey = tfidfCacheKey(folder, limits);
  const pendingAtEntry = tfidfPending.get(vault)?.get(cacheKey);
  if (pendingAtEntry) return pendingAtEntry;

  // Publish a scope-level single-flight before the discovery await. This
  // collapses both directory walks and read/tokenize work for multi-query
  // fan-out. If the corpus mutates, the builder's terminal generation check
  // rejects every waiter; the next request starts the new generation.
  const pendingByScope = tfidfPending.get(vault) ?? new Map<string, Promise<TfidfIndex>>();
  if (!pendingByScope.has(cacheKey) && pendingByScope.size >= MAX_TFIDF_CACHE_SCOPES) {
    throw new TfidfCapacityError("cache_scopes", pendingByScope.size + 1, MAX_TFIDF_CACHE_SCOPES);
  }
  const inFlightBuilds = tfidfInFlightBuilds.get(vault) ?? 0;
  if (inFlightBuilds >= MAX_TFIDF_IN_FLIGHT_BUILDS) {
    throw new TfidfCapacityError("in_flight_builds", inFlightBuilds + 1, MAX_TFIDF_IN_FLIGHT_BUILDS);
  }
  const promise = buildOrReuseTfidfIndex(vault, folder, limits, cacheKey);
  tfidfInFlightBuilds.set(vault, inFlightBuilds + 1);
  pendingByScope.set(cacheKey, promise);
  tfidfPending.set(vault, pendingByScope);
  try {
    const result = await promise;
    const current = tfidfPending.get(vault)?.get(cacheKey);
    if (current === promise) {
      const completedByScope = tfidfCache.get(vault) ?? new Map<string, TfidfIndex>();
      completedByScope.delete(cacheKey);
      completedByScope.set(cacheKey, result);
      trimTfidfCache(completedByScope);
      tfidfCache.set(vault, completedByScope);
    }
    return result;
  } finally {
    const byScope = tfidfPending.get(vault);
    const cur = byScope?.get(cacheKey);
    if (byScope && cur === promise) {
      byScope.delete(cacheKey);
      if (byScope.size === 0) tfidfPending.delete(vault);
    }
    const remainingBuilds = (tfidfInFlightBuilds.get(vault) ?? 1) - 1;
    if (remainingBuilds <= 0) tfidfInFlightBuilds.delete(vault);
    else tfidfInFlightBuilds.set(vault, remainingBuilds);
  }
}

/** Apply LRU scope, document, and sparse-entry totals to one Vault cache. */
function trimTfidfCache(cache: Map<string, TfidfIndex>): void {
  const totals = (): { documents: number; termEntries: number } => {
    let documents = 0;
    let termEntries = 0;
    for (const index of cache.values()) {
      documents += index.docs.length;
      termEntries += index.retainedTermEntries;
    }
    return { documents, termEntries };
  };
  let retained = totals();
  while (
    cache.size > MAX_TFIDF_CACHE_SCOPES ||
    retained.documents > MAX_TFIDF_CACHED_DOCUMENTS ||
    retained.termEntries > MAX_TFIDF_CACHED_TERM_ENTRIES
  ) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
    retained = totals();
  }
}

/** Validate the current listing, reuse a matching cache, or build one exact generation. */
async function buildOrReuseTfidfIndex(
  vault: Vault,
  folder: string | undefined,
  limits: TfidfBuildLimits,
  cacheKey: string
): Promise<TfidfIndex> {
  const entries = await listTfidfCorpus(vault, folder, limits);
  const cached = tfidfCache.get(vault)?.get(cacheKey);
  if (cached && sameCorpus(cached.entriesRef, entries)) return cached;
  return buildTfidfIndexUncached(vault, entries, folder, limits);
}

/** Resolve and validate a closed-world positive-integer build envelope. */
function resolveTfidfBuildLimits(overrides: Partial<TfidfBuildLimits>): TfidfBuildLimits {
  if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
    throw new TypeError("TF-IDF build limits must be an object");
  }
  const allowed = new Set<keyof TfidfBuildLimits>([
    "maxDocuments",
    "maxVisitedEntries",
    "maxDocumentBytes",
    "maxAggregateBytes",
    "maxTokensPerDocument",
    "maxAggregateTokens",
    "maxDistinctTermsPerDocument",
    "maxAggregateDistinctTerms",
    "maxAggregateTermEntries"
  ]);
  const unknown = Object.keys(overrides).find((key) => !allowed.has(key as keyof TfidfBuildLimits));
  if (unknown !== undefined) throw new TypeError(`Unknown TF-IDF build limit ${unknown}`);
  const limits: TfidfBuildLimits = { ...DEFAULT_TFIDF_BUILD_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`TF-IDF build limit ${name} must be a positive safe integer`);
    }
  }
  for (const [name, value] of Object.entries(overrides)) {
    const defaultValue = DEFAULT_TFIDF_BUILD_LIMITS[name as keyof TfidfBuildLimits];
    if (value !== undefined && value > defaultValue) {
      throw new TypeError(`TF-IDF build limit ${name} may lower but not exceed the safe default ${defaultValue}`);
    }
  }
  return limits;
}

/** Scope + resource envelope form one cache namespace. */
function tfidfCacheKey(folder: string | undefined, limits: TfidfBuildLimits): string {
  return JSON.stringify([folder ?? null, ...Object.values(limits)]);
}

/** Discover a bounded corpus and fail closed rather than returning a prefix. */
async function listTfidfCorpus(
  vault: Vault,
  folder: string | undefined,
  limits: TfidfBuildLimits
): Promise<FileEntry[]> {
  // A few internal tests and older programmatic adapters provide the original
  // minimal Vault surface. Production Vault instances always take the bounded
  // branch; the compatibility branch still fails closed at maxDocuments.
  if (typeof vault.listFilesByExtensionsBounded !== "function") {
    const entries = await vault.listMarkdown(folder);
    if (entries.length > limits.maxDocuments) {
      throw new TfidfCapacityError("documents", entries.length, limits.maxDocuments);
    }
    return entries;
  }
  const bounded = await vault.listFilesByExtensionsBounded(
    [".md"],
    limits.maxDocuments,
    limits.maxVisitedEntries,
    folder
  );
  if (!bounded.complete) {
    if (bounded.entries.length >= limits.maxDocuments) {
      throw new TfidfCapacityError("documents", limits.maxDocuments + 1, limits.maxDocuments);
    }
    if (bounded.visitedEntries > limits.maxVisitedEntries) {
      throw new TfidfCapacityError("visited_entries", bounded.visitedEntries, limits.maxVisitedEntries);
    }
    throw new TfidfCapacityError("listing_incomplete", bounded.visitedEntries, limits.maxVisitedEntries);
  }
  return bounded.entries;
}

/** Compatibility receipt for synthetic adapters; production entries never use it. */
function tfidfEntryRevision(entry: FileEntry): string {
  return entry.sourceRevision ?? `synthetic-v1:${entry.relPath}:${entry.mtimeMs}:${String(entry.sizeBytes)}`;
}

/** Staging-only read in production, with the historical adapter shape retained in tests. */
async function readTfidfNote(
  vault: Vault,
  entry: FileEntry
): Promise<{ content: string; parsed: { body: string }; mtimeMs: number }> {
  const reader =
    typeof vault.readNoteUncached === "function" ? vault.readNoteUncached.bind(vault) : vault.readNote.bind(vault);
  const note = await reader(entry.absPath, entry.mtimeMs);
  const body = note.parsed.body;
  return {
    content: typeof note.content === "string" ? note.content : body,
    parsed: { body },
    mtimeMs: typeof note.mtimeMs === "number" ? note.mtimeMs : entry.mtimeMs
  };
}

/** Corpus-snapshot equality: same ordered file set and source generations. */
function sameCorpus(ref: FileEntry[], entries: FileEntry[]): boolean {
  return (
    ref.length === entries.length &&
    ref.every((entry, index) => {
      const current = entries[index];
      if (!current || current.relPath !== entry.relPath) return false;
      if (entry.sourceRevision !== undefined || current.sourceRevision !== undefined) {
        return entry.sourceRevision !== undefined && entry.sourceRevision === current.sourceRevision;
      }
      return entry.mtimeMs === current.mtimeMs && entry.sizeBytes === current.sizeBytes;
    })
  );
}

/** Exact UTF-8 source digest used to bind a vector to later snippet bytes. */
function tfidfContentDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** The actual read+tokenize+weight corpus build (rc.15 — extracted from
 *  {@link buildTfidfIndex} so the single-flight wrapper owns cache publication).
 *  Returns an unpublished result; the wrapper publishes it only when this
 *  promise is still the newest build for the vault. */
async function buildTfidfIndexUncached(
  vault: Vault,
  entries: FileEntry[],
  folder: string | undefined,
  limits: TfidfBuildLimits
): Promise<TfidfIndex> {
  type RawDoc = {
    entry: FileEntry;
    mtimeMs: number;
    sourceRevision: string;
    contentDigest: string;
    tf: Map<string, number>;
  };
  const rawDocs: RawDoc[] = [];
  const docFreq = new Map<string, number>();
  let aggregateBytes = 0;
  let aggregateTokens = 0;
  let aggregateTermEntries = 0;
  for (const e of entries) {
    if (e.sizeBytes !== undefined) {
      if (e.sizeBytes > limits.maxDocumentBytes) {
        throw new TfidfCapacityError("document_bytes", e.sizeBytes, limits.maxDocumentBytes);
      }
      if (aggregateBytes + e.sizeBytes > limits.maxAggregateBytes) {
        throw new TfidfCapacityError("aggregate_bytes", aggregateBytes + e.sizeBytes, limits.maxAggregateBytes);
      }
    }
    const sourceRevision = tfidfEntryRevision(e);
    const { content, parsed, mtimeMs } = await readTfidfNote(vault, e);
    const sourceBytes = Buffer.byteLength(content, "utf8");
    if (sourceBytes > limits.maxDocumentBytes) {
      throw new TfidfCapacityError("document_bytes", sourceBytes, limits.maxDocumentBytes);
    }
    aggregateBytes += sourceBytes;
    if (aggregateBytes > limits.maxAggregateBytes) {
      throw new TfidfCapacityError("aggregate_bytes", aggregateBytes, limits.maxAggregateBytes);
    }
    if (mtimeMs !== e.mtimeMs) throw new TfidfGenerationChangedError();
    const tf = new Map<string, number>();
    let documentTokens = 0;
    for (const token of iterateTfidfTokens(parsed.body)) {
      documentTokens += 1;
      aggregateTokens += 1;
      if (documentTokens > limits.maxTokensPerDocument) {
        throw new TfidfCapacityError("document_tokens", documentTokens, limits.maxTokensPerDocument);
      }
      if (aggregateTokens > limits.maxAggregateTokens) {
        throw new TfidfCapacityError("aggregate_tokens", aggregateTokens, limits.maxAggregateTokens);
      }
      const count = tf.get(token);
      if (count === undefined) {
        if (tf.size + 1 > limits.maxDistinctTermsPerDocument) {
          throw new TfidfCapacityError("document_distinct_terms", tf.size + 1, limits.maxDistinctTermsPerDocument);
        }
        aggregateTermEntries += 1;
        if (aggregateTermEntries > limits.maxAggregateTermEntries) {
          throw new TfidfCapacityError("aggregate_term_entries", aggregateTermEntries, limits.maxAggregateTermEntries);
        }
        const priorDocumentFrequency = docFreq.get(token);
        if (priorDocumentFrequency === undefined) {
          if (docFreq.size + 1 > limits.maxAggregateDistinctTerms) {
            throw new TfidfCapacityError(
              "aggregate_distinct_terms",
              docFreq.size + 1,
              limits.maxAggregateDistinctTerms
            );
          }
        }
        docFreq.set(token, (priorDocumentFrequency ?? 0) + 1);
        tf.set(token, 1);
      } else {
        tf.set(token, count + 1);
      }
    }
    rawDocs.push({
      entry: e,
      mtimeMs,
      sourceRevision,
      contentDigest: tfidfContentDigest(content),
      tf
    });
  }

  const finalEntries = await listTfidfCorpus(vault, folder, limits);
  if (!sameCorpus(entries, finalEntries)) throw new TfidfGenerationChangedError();

  // Smoothed IDF: ln(1 + N / (1 + df)). Smoothing keeps every-doc terms
  // non-zero and tames inflation on small vaults.
  const N = rawDocs.length || 1;
  const idf = new Map<string, number>();
  for (const [term, df] of docFreq) {
    idf.set(term, Math.log(1 + N / (1 + df)));
  }

  const docs: DocVector[] = [];
  for (const r of rawDocs) {
    const weights = new Map<string, number>();
    let normSq = 0;
    for (const [term, count] of r.tf) {
      const w = (1 + Math.log(count)) * (idf.get(term) ?? 0);
      if (w === 0) continue;
      weights.set(term, w);
      normSq += w * w;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (const [t, w] of weights) weights.set(t, w / norm);
    }
    r.tf.clear();
    docs.push({
      relPath: r.entry.relPath,
      basename: r.entry.basename,
      mtimeMs: r.mtimeMs,
      sourceRevision: r.sourceRevision,
      contentDigest: r.contentDigest,
      weights
    });
  }

  return { docs, idf, entriesRef: finalEntries, retainedTermEntries: aggregateTermEntries };
}

/**
 * One hit from {@link semanticSearch}. `matched_terms` are the query tokens
 * that contributed to the cosine score, sorted by IDF (rarest first).
 */
export interface SemanticHit {
  /** Vault-relative path of the matching note. */
  path: string;
  /** `.md`-stripped basename for display. */
  title: string;
  /** Cosine similarity in `[0, 1]`, rounded to 4 decimals. Sort key. */
  score: number;
  /** ~120-char excerpt centered on the first matched term in the body. */
  snippet: string;
  /** Up to 8 query tokens that contributed, sorted by IDF desc (rarest first). */
  matched_terms: string[];
  /** ISO-8601 modification time of the note. */
  mtime: string;
  /** v3.10 — whole days since `mtime` (freshness signal; never negative). */
  age_days: number;
  /** v3.10 — `true` when older than the default stale threshold (365d). */
  stale: boolean;
}

/**
 * Pure-JS lexical search via TF-IDF cosine similarity.
 *
 * Builds (or reuses) a bounded, folder-scoped TF-IDF index, then ranks notes
 * by cosine similarity over exact normalized token overlap. TF-IDF weights
 * rare shared words; it does not infer synonyms, paraphrases, or related terms
 * that are absent from the query. Zero native deps — works on every platform
 * with no model download. For conceptual retrieval use
 * {@link embeddingsSearch}; for graceful-degradation fusion use
 * {@link searchHybrid}.
 *
 * @param vault - The vault to search.
 * @param args - `query` is required. `limit` defaults to 10. `min_score`
 *   defaults to 0.05 — anything below is pruned. `folder` scopes both corpus
 *   discovery and IDF to a subdirectory.
 * @returns An envelope with `query`, `total_docs` (corpus size), `method`
 *   (always `"tfidf-cosine"`), and `matches` sorted by `score` desc.
 * @throws {Error} If `query` is empty / whitespace-only.
 * @example
 * ```ts
 * const result = await semanticSearch(vault, {
 *   query: "vector retrieval cosine",
 *   limit: 5
 * });
 * for (const hit of result.matches) {
 *   console.log(hit.path, hit.score, hit.matched_terms);
 * }
 * ```
 */
export async function semanticSearch(
  vault: Vault,
  args: { query: string; folder?: string; limit?: number; min_score?: number }
): Promise<{ query: string; total_docs: number; method: "tfidf-cosine"; matches: SemanticHit[] }> {
  await vault.ensureExists();
  const limit = args.limit ?? 10;
  const minScore = args.min_score ?? 0.05;
  if (!args.query.trim()) throw new Error("query must not be empty");
  if (Buffer.byteLength(args.query, "utf8") > 64 * 1024) {
    throw new Error("query exceeds the 65536-byte TF-IDF input limit");
  }

  const semanticLimits = resolveTfidfBuildLimits({});
  const { docs, idf, entriesRef } = await buildTfidfIndex(vault, args.folder, semanticLimits);

  // Vectorize query with the same streaming tokenizer. There is no duplicate
  // flat token array, and exact OOV queries return immediately even when the
  // caller explicitly sets min_score=0.
  const qTf = new Map<string, number>();
  let queryTokens = 0;
  for (const token of iterateTfidfTokens(args.query)) {
    queryTokens += 1;
    if (queryTokens > 4096) throw new Error("query exceeds the 4096-token TF-IDF input limit");
    qTf.set(token, (qTf.get(token) ?? 0) + 1);
  }
  const qWeights = new Map<string, number>();
  let qNormSq = 0;
  for (const [t, count] of qTf) {
    const w = (1 + Math.log(count)) * (idf.get(t) ?? 0);
    if (w === 0) continue;
    qWeights.set(t, w);
    qNormSq += w * w;
  }
  const qNorm = Math.sqrt(qNormSq);
  if (qNorm > 0) {
    for (const [t, w] of qWeights) qWeights.set(t, w / qNorm);
  }
  if (qWeights.size === 0) {
    const finalEntries = await listTfidfCorpus(vault, args.folder, semanticLimits);
    if (!sameCorpus(entriesRef, finalEntries)) throw new TfidfGenerationChangedError();
    return { query: args.query, total_docs: docs.length, method: "tfidf-cosine", matches: [] };
  }

  // Cosine = Σ q[t]·d[t] over shared terms (both vectors are L2-normed).
  const scored: Array<{ doc: DocVector; score: number; matchedTerms: string[] }> = [];
  for (const doc of docs) {
    let s = 0;
    const matched: string[] = [];
    for (const [t, qw] of qWeights) {
      const dw = doc.weights.get(t);
      if (dw !== undefined) {
        s += qw * dw;
        matched.push(t);
      }
    }
    if (s <= 0 || s < minScore) continue;
    scored.push({ doc, score: s, matchedTerms: matched });
  }
  scored.sort((a, b) => b.score - a.score || a.doc.relPath.localeCompare(b.doc.relPath));

  const now = Date.now(); // v3.10 — one staleness reference for all hits in this response
  const staged: Array<{ doc: DocVector; hit: SemanticHit }> = [];
  let cursor = 0;
  while (staged.length < limit && cursor < scored.length) {
    const candidate = scored[cursor];
    cursor += 1;
    if (!candidate) continue;
    const { doc, score, matchedTerms } = candidate;
    matchedTerms.sort((a, b) => (idf.get(b) ?? 0) - (idf.get(a) ?? 0));
    try {
      const note = await readTfidfNote(vault, {
        absPath: vault.resolveInside(doc.relPath),
        relPath: doc.relPath,
        basename: doc.basename,
        mtimeMs: doc.mtimeMs,
        sourceRevision: doc.sourceRevision
      });
      if (note.mtimeMs !== doc.mtimeMs || tfidfContentDigest(note.content) !== doc.contentDigest) continue;
      const body = note.parsed.body;
      let snippetText = "";
      for (const term of matchedTerms) {
        const idx = foldedIndexOf(body, term);
        if (idx >= 0) {
          const { snippet } = sliceSnippet(body, idx, term.length);
          snippetText = snippet;
          break;
        }
      }
      staged.push({
        doc,
        hit: {
          path: doc.relPath,
          title: stripMd(doc.basename),
          score: Math.round(score * 10000) / 10000,
          snippet: snippetText,
          matched_terms: matchedTerms.slice(0, 8),
          mtime: new Date(doc.mtimeMs).toISOString(),
          ...computeStaleness(doc.mtimeMs, now)
        }
      });
    } catch {
      // A deleted/replaced/private candidate is not evidence for this response.
    }

    // Re-admit every staged candidate after the latest await. If a rejected
    // top hit leaves space, continue into lower-ranked candidates, then repeat
    // the same terminal check. The final Promise.all is the last await before
    // returning the public result.
    if (staged.length >= limit || cursor === scored.length) {
      const revisions = await Promise.all(
        staged.map(async ({ doc }) => {
          if (typeof vault.sourceState !== "function") return doc.sourceRevision;
          try {
            const state = await vault.sourceState(doc.relPath);
            return state.mtimeMs === doc.mtimeMs ? state.sourceRevision : null;
          } catch {
            return null;
          }
        })
      );
      for (let index = staged.length - 1; index >= 0; index -= 1) {
        if (revisions[index] !== staged[index]?.doc.sourceRevision) staged.splice(index, 1);
      }
    }
  }

  const finalEntries = await listTfidfCorpus(vault, args.folder, semanticLimits);
  if (!sameCorpus(entriesRef, finalEntries)) throw new TfidfGenerationChangedError();
  return {
    query: args.query,
    total_docs: docs.length,
    method: "tfidf-cosine",
    matches: staged.slice(0, limit).map(({ hit }) => hit)
  };
}

// ─── obsidian_embeddings_search (v2.0 alpha — ML embeddings retrieval) ──────
// Hits a persistent vector index built by `enquire-mcp build-embeddings`. If
// the user hasn't run that yet, returns a clean `index_missing` error rather
// than blocking inside the model load (which can take ~30s on first call).
//
// The index is opt-in and out-of-band: we don't load any ONNX runtime or
// model files unless the tool is actually invoked. Cold path is identical to
// `obsidian_semantic_search` (TF-IDF, no native deps, instant).

/**
 * One chunk-level hit from {@link embeddingsSearch}.
 *
 * Unlike {@link SemanticHit}, embedding hits are chunk-scoped (not note-
 * scoped) — `chunk_index` / `line_start` / `line_end` let the agent jump to
 * the exact paragraph that matched.
 */
export interface EmbedHit {
  /** Vault-relative path of the source file (markdown or PDF). */
  path: string;
  /** `.md`/`.pdf`-stripped basename for display. */
  title: string;
  /** Cosine score in `[-1, 1]`, rounded to 4 decimals. Sort key. */
  score: number;
  /** ~240-char excerpt from the matching chunk. */
  snippet: string;
  /** 0-based chunk number within the source file. */
  chunk_index: number;
  /** 1-based start line of the chunk in the source file. */
  line_start: number;
  /** 1-based end line of the chunk (inclusive). */
  line_end: number;
  /** v2.8.0 — content-source kind ("md" | "pdf"). */
  kind: "md" | "pdf";
}

// The committed generation is process-private orchestration metadata, not a
// new MCP response field. Hybrid search consumes it before cloning/returning
// an embedding hit so the public JSON contract stays unchanged.
const embedHitReceipts = new WeakMap<EmbedHit, EmbedSourceReceipt>();

/**
 * Envelope returned by {@link embeddingsSearch}.
 *
 * `total_chunks` is the full index size (post-exclusion filtering), useful
 * for sanity-checking that the agent's `build-embeddings` actually ran on
 * the expected corpus.
 */
export interface EmbedSearchResponse {
  query: string;
  method: "embeddings-cosine";
  model: string;
  total_chunks: number;
  matches: EmbedHit[];
  /**
   * v3.1.0 — present + true when retrieval used the agent-supplied
   * `hypothetical_answer` as the embedding seed (HyDE). Lets clients
   * audit whether they're seeing raw-query or HyDE-augmented results.
   */
  hyde?: boolean;
}

/**
 * v2.13.0 — optional HNSW context. When passed, embeddingsSearch routes
 * the k-NN lookup through the in-memory approximate nearest-neighbor index
 * instead of the O(n) brute-force cosine in EmbedDb.search().
 * `rowByLabel` is sidecar/bootstrap metadata established at HNSW build time
 * (typically labels are `embeddings.id`, set in
 * `EmbedDb.getAllVectors()`).
 */
export interface HnswSearchContext {
  index: {
    readonly size: number;
    searchKnn(q: Float32Array, k: number, opts?: { ef?: number }): { labels: number[]; distances: number[] };
  };
  rowByLabel: ReadonlyMap<
    number,
    {
      rel_path: string;
      chunk_index: number;
      line_start: number;
      line_end: number;
      text_preview: string;
      kind: "md" | "pdf";
    }
  >;
  ef?: number;
  /**
   * v3.6.2 HN-4 — embedding-model alias the HNSW index was built with
   * (e.g. "multilingual" or "bge"). At search time we verify that the
   * embedder used to encode the query produces vectors in the SAME
   * vector space as the index. CRIT-1 (v3.6.1) fixed the build-side
   * silent destruction; this is the corresponding search-side guard.
   *
   * If the search-time embedder model doesn't match this alias, the
   * stored vectors and the query vector are from different vector
   * spaces — cosine returns garbage similarities. We throw instead of
   * returning garbage; the agent / user can correct the
   * `--embedding-model` flag and retry.
   */
  modelAlias: string;
  /** Physical EmbedDb instance from which this graph was admitted. */
  dbInstanceUuid: string;
  /** Durable EmbedDb mutation epoch from which this graph was admitted. */
  dbMutationEpoch: number;
  /**
   * Mutable watcher health shared by reference. A false HNSW flag routes the
   * request through the authoritative EmbedDb brute-force path after an
   * uncertain native live-update instead of querying a partial graph.
   */
  health?: Readonly<{ hnswUsable: boolean }>;
}

/**
 * Select the HNSW route only while its live graph remains trustworthy.
 *
 * @param hnsw - Optional prepared HNSW context.
 * @returns The context while healthy; otherwise null for EmbedDb fallback.
 */
export function selectUsableHnswContext(hnsw?: HnswSearchContext | null): HnswSearchContext | null {
  return hnsw?.health?.hnswUsable === false ? null : (hnsw ?? null);
}

/**
 * Confirm that an HNSW graph names the exact currently-open EmbedDb generation.
 *
 * @param hnsw - Prepared in-memory graph authority.
 * @param generation - Cheap transactional identity captured from EmbedDb.
 * @returns True only when both the physical UUID and mutation epoch match.
 */
export function hnswContextMatchesEmbedDbGeneration(
  hnsw: HnswSearchContext,
  generation: EmbedDbGenerationIdentity
): boolean {
  return hnsw.dbInstanceUuid === generation.dbInstanceUuid && hnsw.dbMutationEpoch === generation.dbMutationEpoch;
}

function embedSearchGenerationChangedError(): Error {
  return new Error("Embedding index changed during search; retry the request");
}

/** One receipt per ranked source so a sibling-note mutation is not a search key. */
function uniqueEmbedSourceReceipts(hits: readonly EmbedReceiptSearchHit[]): EmbedSourceReceipt[] {
  const seen = new Set<string>();
  const receipts: EmbedSourceReceipt[] = [];
  for (const hit of hits) {
    const key = `${hit.kind}\0${hit.rel_path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    receipts.push({
      rel_path: hit.rel_path,
      kind: hit.kind,
      indexed_mtime_ms: hit.indexed_mtime_ms,
      indexed_revision: hit.indexed_revision
    });
  }
  return receipts;
}

/**
 * Refuse mixed-generation ranked bytes: the physical EmbedDb instance must be
 * unchanged, and every ranked source receipt must still be current. The
 * whole-database mutation epoch is not a search equality key.
 */
function assertEmbedSearchGenerationStillCurrent(
  db: {
    captureGenerationIdentity(): EmbedDbGenerationIdentity;
    currentSourceReceiptMask(receipts: readonly EmbedSourceReceipt[]): boolean[];
  },
  searchGeneration: EmbedDbGenerationIdentity,
  rankedHits: readonly EmbedReceiptSearchHit[]
): void {
  const finalGeneration = db.captureGenerationIdentity();
  if (finalGeneration.dbInstanceUuid !== searchGeneration.dbInstanceUuid) {
    throw embedSearchGenerationChangedError();
  }
  const receipts = uniqueEmbedSourceReceipts(rankedHits);
  const receiptBatch = 512;
  for (let offset = 0; offset < receipts.length; offset += receiptBatch) {
    const batch = receipts.slice(offset, offset + receiptBatch);
    const mask = db.currentSourceReceiptMask(batch);
    if (mask.length !== batch.length || mask.some((current) => current !== true)) {
      throw embedSearchGenerationChangedError();
    }
  }
}

function watcherSemanticRouteIsQuarantined(health?: Readonly<{ semanticUsable: boolean }> | null): boolean {
  return health?.semanticUsable === false;
}

const SEMANTIC_ROUTE_QUARANTINED =
  "Embedding search is quarantined for this server generation: the live watcher's event queue overflowed, so " +
  "the in-memory semantic route may no longer match disk. The on-disk embedding index is intact — restart the " +
  "server; no rebuild is needed.";

/**
 * Refuse every embedding-search route while the on-disk watcher activation
 * guard is still armed (an interrupted startup left the interlock in place).
 *
 * @param embedFile - Prepared embedding database path.
 * @param vaultRoot - Canonical vault root that must own any present database.
 * @returns A promise that resolves only when no activation guard exists.
 */
async function assertEmbeddingIndexNotQuarantined(embedFile: string, vaultRoot: string): Promise<void> {
  try {
    await assertWatcherActivationGuardClear(embedFile);
  } catch (error) {
    const { assertEmbedDbRecoveryOwnership } = await import("../embed-db.js");
    await assertEmbedDbRecoveryOwnership(embedFile, vaultRoot);
    throw new Error(
      "Embedding index is quarantined after an incomplete watcher startup. Stop every enquire-mcp process " +
        "for this vault, then run the strict `enquire-mcp clear-embeddings --vault <your-vault>` recovery. " +
        "If this search uses a custom embedding index, repeat its exact `--embed-file` option during recovery " +
        "and rebuild; the absolute path is intentionally omitted here. " +
        "It refuses unsafe or foreign interlock shapes before deleting indexes; if it refuses, ask the server " +
        "operator to inspect the guard without following it and remove it only after a manual ownership audit. " +
        "Rebuild with the same model, quantization, late-chunk, privacy and PDF settings, then restart.",
      { cause: error }
    );
  }
}

/**
 * v3.6.2 HN-4 — assert that the query-time embedder model matches the
 * HNSW index's build-time model. Standalone helper so the check is
 * unit-testable in isolation from `embeddingsSearch` (which depends on
 * loading the real ONNX embedder runtime).
 *
 * Throws a clear, actionable error on mismatch instead of letting the
 * caller compute cosine distances between vectors from two different
 * vector spaces (which would silently return garbage similarities).
 *
 * @param embedderAlias - The alias of the embedder being used at search
 *   time (typically `embedder.model.alias` after `loadEmbedder(...)`).
 * @param hnswAlias - The alias the HNSW index was built with (stored
 *   on the {@link HnswSearchContext} at server boot).
 * @throws {Error} If the aliases differ.
 */
export function assertHnswModelMatchesEmbedder(embedderAlias: string, hnswAlias: string): void {
  if (embedderAlias !== hnswAlias) {
    throw new Error(
      `HNSW model mismatch: index was built with embedding model '${hnswAlias}' ` +
        `but the search is using '${embedderAlias}'. ` +
        `The cosine similarities would be meaningless (vectors come from different spaces). ` +
        `Fix: re-run \`enquire-mcp build-embeddings --vault <path> --embedding-model ${embedderAlias}\` ` +
        `(rebuilds the index against the search-time model), ` +
        `OR restart \`serve\` without overriding the model in tool args (the embed-db's meta is honored automatically).`
    );
  }
}

/**
 * v3.9.0-rc.3 R-10 — adaptive HNSW refill loop for under-returned
 * semantic-search queries.
 *
 * Background: the embed-db can contain entries for paths that the
 * privacy filter (`vault.isExcluded`) then drops at response-build
 * time. Pre-3.9.0-rc.3:
 *   - v2.13.0 fetched `limit * 2` from HNSW.
 *   - v3.8.0-rc.9 raised to `max(overFetch * 3, 50)` (effective 6× limit).
 *   - But both were STATIC multipliers — a vault with 80% excluded
 *     entries still under-returned because filtering left < limit.
 *
 * The adaptive loop solves this self-tuningly: if after filtering
 * the result set is < limit AND k < maxLabels, double k and try again.
 * Bounded by `maxAttempts` (default 3) so a fully-exhausted query
 * doesn't burn arbitrary CPU. Most vaults converge on the first
 * attempt (typical exclude ratio < 20%); the refill engages only
 * for long-tail privacy-heavy configurations.
 *
 * Pure function. The HNSW search and filter callbacks are injected so
 * tests can drive the loop with stub searchKnn + filter implementations.
 *
 * @param ctx - Loop inputs:
 *   - `initialK`: first attempt's k (typically `max(overFetch * 3, 50)`)
 *   - `maxLabels`: index size; k is capped at this
 *   - `limit`: caller's desired top-K (loop stops once filtered ≥ limit)
 *   - `searchKnn(k)`: HNSW search returning labels + distances arrays
 *   - `filter(labels, distances)`: apply min_score / folder / privacy
 *     filters; returns a post-filtered hit array
 *   - `maxAttempts`: bound on iterations (default 3)
 * @returns the final filtered hit array (may still be < limit if even
 *   the saturated k+filter couldn't satisfy — caller must handle).
 */
export function adaptiveHnswRefill<T>(ctx: {
  initialK: number;
  maxLabels: number;
  limit: number;
  searchKnn: (k: number) => { labels: number[]; distances: number[] };
  filter: (labels: number[], distances: number[]) => T[];
  maxAttempts?: number;
}): T[] {
  const maxAttempts = ctx.maxAttempts ?? 3;
  let k = Math.min(ctx.initialK, ctx.maxLabels);
  let filtered: T[] = [];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const result = ctx.searchKnn(k);
    filtered = ctx.filter(result.labels, result.distances);
    if (filtered.length >= ctx.limit) break;
    if (k >= ctx.maxLabels) break; // saturated — re-search would yield same set
    k = Math.min(k * 2, ctx.maxLabels);
  }
  return filtered;
}

/**
 * v3.1.0 — pick the text that should be embedded for an embeddings-search
 * call. HyDE-augmented retrieval prefers the agent-supplied
 * `hypothetical_answer` (Gao et al 2023); falls back to the raw query
 * when that's absent / empty / whitespace-only.
 *
 * Pure helper so we can unit-test the decision in isolation (the real
 * `embeddingsSearch` function loads the @huggingface/transformers
 * embedder, which is out of scope for unit tests).
 */
export function pickEmbedTextForHyde(args: { query: string; hypothetical_answer?: string }): {
  text: string;
  usedHyde: boolean;
} {
  const ha = args.hypothetical_answer?.trim() ?? "";
  if (ha.length > 0) return { text: ha, usedHyde: true };
  return { text: args.query, usedHyde: false };
}

/**
 * ML embeddings retrieval — k-NN over a persistent vector index.
 *
 * Hits a `.embed.db` (SQLite) built by `enquire-mcp build-embeddings`. The
 * index is **opt-in and out-of-band**: this function lazy-loads the
 * `@huggingface/transformers` runtime + the embedder model only when called.
 * If the user hasn't run `build-embeddings`, returns a clean error pointing
 * to the setup command instead of blocking inside model load.
 *
 * Supports HyDE (Hypothetical Document Embeddings, Gao et al 2023): pass
 * `hypothetical_answer` and that text is embedded instead of `query` —
 * typically +2-5 NDCG@10 on under-specified queries. Optional HNSW
 * approximate nearest-neighbor acceleration is used when an
 * {@link HnswSearchContext} is provided; otherwise falls back to brute-force
 * cosine in `EmbedDb`.
 *
 * Privacy contract: hits are filtered through `vault.isExcluded()` before
 * return — entries in the `.embed.db` for paths now matched by
 * `--exclude-glob` / `--read-paths` never leak through. To keep the returned
 * count stable under normal exclude-glob use, the search over-fetches by 2×
 * (brute-force) or 6× (HNSW). Under extreme configurations where the majority
 * of the embed-db is excluded, fewer than `limit` results may be returned —
 * this is accepted behavior: privacy takes precedence over result count.
 *
 * @param vault - The vault. Used for path-exclusion filtering and to error
 *   on missing index with a guidance message.
 * @param args - `query` is required + non-empty. `limit` defaults to 10,
 *   `min_score` to 0.3 (relatively high cosine floor — embeddings cosine
 *   has a tighter distribution than TF-IDF). `model` overrides the
 *   embedder alias. `hypothetical_answer` enables HyDE.
 * @param embedFile - Absolute path to the `.embed.db`, or `null` when this
 *   prepared server generation froze embeddings as unavailable. Existence is
 *   checked before any model load so the error message is fast and clear.
 * @param hnsw - Optional HNSW index context. When passed, k-NN routes
 *   through HNSW instead of brute-force cosine.
 * @param watcherHealth - Optional semantic-route health for this prepared
 *   server generation. A quarantined semantic route rejects instead of
 *   returning a stale post-failure index.
 * @returns An {@link EmbedSearchResponse} with chunk-level matches and a
 *   `hyde: true` marker iff HyDE actually fired.
 * @throws {TypeError} If a non-null `embedFile` does not end exactly in
 *   `.embed.db`; admission runs before vault or index filesystem I/O.
 * @throws {Error} If `query` is empty, the embed db doesn't exist, the
 *   embedder fails to load, or returns no vectors for the query.
 * @example
 * ```ts
 * const result = await embeddingsSearch(
 *   vault,
 *   {
 *     query: "How do BM25 and embeddings compare on multilingual recall?",
 *     limit: 10,
 *     hypothetical_answer: "BM25 dominates on rare-term Latin queries..."
 *   },
 *   "/path/to/vault.embed.db"
 * );
 * console.log(result.matches[0]?.path, result.hyde); // true
 * ```
 */
export async function embeddingsSearch(
  vault: Vault,
  args: {
    query: string;
    folder?: string;
    limit?: number;
    min_score?: number;
    model?: string;
    /**
     * v3.1.0 — HyDE (Hypothetical Document Embeddings) augmentation.
     * When set, this string is embedded instead of `query`. The agent
     * generates a synthetic answer to its own question, embeds *that*,
     * and retrieves against the answer-shaped vector — typically beats
     * raw-query retrieval on under-specified queries by +2-5 NDCG@10.
     * The `query` string is still echoed in the response for caller
     * audit-trail; it does NOT influence retrieval when `hypothetical_answer`
     * is present.
     */
    hypothetical_answer?: string;
  },
  embedFile: string | null,
  hnsw?: HnswSearchContext | null,
  watcherHealth?: Readonly<{ semanticUsable: boolean }> | null
): Promise<EmbedSearchResponse> {
  if (embedFile !== null) assertEmbedDbFilePath(embedFile);
  await vault.ensureExists();
  if (!args.query.trim()) throw new Error("query must not be empty");
  if (embedFile === null) {
    throw new Error(
      "Embedding index was unavailable when this server started. Build it with " +
        "`enquire-mcp build-embeddings --vault <your-vault>`, then restart the server."
    );
  }
  if (watcherSemanticRouteIsQuarantined(watcherHealth)) {
    throw new Error(SEMANTIC_ROUTE_QUARANTINED);
  }
  await assertEmbeddingIndexNotQuarantined(embedFile, vault.root);
  // v3.1.0 — pick the actual text to embed. HyDE prefers the
  // hypothetical answer when present; otherwise fall back to the query.
  const { text: embedText, usedHyde } = pickEmbedTextForHyde(args);
  const limit = args.limit ?? 10;
  const minScore = args.min_score ?? 0.3;

  // Lazy-load embed-db + embeddings only when the tool is actually called.
  const [
    { discoverEmbedDbConfigCached, EmbedDb },
    { loadEmbedder, resolveModel, resolveStoredEmbeddingConfiguration }
  ] = await Promise.all([import("../embed-db.js"), import("../embeddings.js")]);

  // One bounded discovery distinguishes a genuinely missing database from a
  // present empty, owned, or refused artifact without laundering fail-soft
  // uncertainty into a default writer configuration.
  const discovered = await discoverEmbedDbConfigCached(embedFile, vault.root);
  if (discovered.kind === "missing") {
    // v3.9.0-rc.34 (deep-audit P-3) — this error propagates to the MCP client
    // (a tool-handler throw), so on bearer-auth `serve-http` it must NOT echo
    // the absolute vault path / embed-db path (filesystem fingerprinting).
    // Sanitized to a path-free, still-actionable remediation. (Both `embedFile`
    // and `vault.root` were absolute; the auditor flagged only `vault.root`.)
    throw new Error(
      "Embedding index not found. " +
        "Run `enquire-mcp build-embeddings --vault <your-vault>` to build it " +
        "(first-time setup also needs `enquire-mcp install-model multilingual`)."
    );
  }

  // v3.6.2 K-1a — discover the existing embed-db's model_alias BEFORE open,
  // so bootstrapSchema() doesn't DROP TABLE when the user built embeddings
  // with `--embedding-model bge` but searches with the default
  // `multilingual` model (or vice versa). v3.6.1 CRIT-1 fix only closed
  // the `serve --use-hnsw` path; this runtime hot path (every
  // obsidian_search + obsidian_embeddings_search call) was still
  // destroying data on every query. External audit on v3.6.1 caught this
  // (K-1 residual class). Honor the stored alias unless caller passes
  // `args.model` explicitly.
  //
  // v3.7.0 L-1 — cached discovery keeps the SQLite read-only admission read
  // off the hot path after the first search for a file/root/mtime/size tuple.
  // Invalidation covers clear-embeddings + build-embeddings rebuilds while
  // the cache key keeps different expected roots from sharing authority.
  if (discovered.kind === "refused") {
    throw new Error("Embedding index configuration could not be verified");
  }
  const storedConfiguration = discovered.kind === "owned" ? resolveStoredEmbeddingConfiguration(discovered.meta) : null;
  // v3.7.5 CRITICAL — external-audit caught read-only-search-can-DROP
  // (K-1-class sibling that v3.6.4 cli.ts closure didn't model).
  // Read-only search MUST NOT trigger destructive rebuild. Pre-fix: if user passed
  // `embedding_model` override that differed from the stored model_alias,
  // the EmbedDb open path would DROP TABLE embeddings and rebuild as the
  // user's choice. That's a data-loss side effect from a read-only tool.
  // Now: if user-explicit override mismatches stored alias, throw a
  // clear actionable error — never silently destroy the index. To
  // intentionally switch models, the user must run
  // `enquire-mcp clear-embeddings` + `build-embeddings --embedding-model X`
  // explicitly (those paths are documented write/build operations).
  if (args.model && storedConfiguration && args.model !== storedConfiguration.model.alias) {
    throw new Error(
      `embeddingsSearch: requested model '${args.model}' does not match the embed-db's stored model '${storedConfiguration.model.alias}'. ` +
        `Read-only search refuses to rebuild the index. ` +
        `To switch models, run: enquire-mcp clear-embeddings --vault <path> && enquire-mcp build-embeddings --vault <path> --embedding-model ${args.model}`
    );
  }
  const honoredAlias = args.model ?? storedConfiguration?.model.alias;
  const honoredQuant = storedConfiguration?.quantization ?? "f32";
  const model = resolveModel(honoredAlias);
  if (!args.model && storedConfiguration && storedConfiguration.model.alias !== resolveModel(undefined).alias) {
    process.stderr.write(
      `enquire: embeddingsSearch — honoring embed-db's stored model '${storedConfiguration.model.alias}' (avoids DROP TABLE on schema mismatch); pass args.model to override.\n`
    );
  }
  const db = new EmbedDb({
    file: embedFile,
    vaultRoot: vault.root,
    modelAlias: model.alias,
    dim: model.dim,
    quantization: honoredQuant
  });
  await db.open(discovered);
  try {
    let total = db.totalChunks();
    if (total === 0) {
      if (watcherSemanticRouteIsQuarantined(watcherHealth)) {
        throw new Error(SEMANTIC_ROUTE_QUARANTINED);
      }
      return { query: args.query, method: "embeddings-cosine", model: model.alias, total_chunks: 0, matches: [] };
    }
    // v3.7.5 CRITICAL — external-audit caught embedder/db model mismatch
    // (a residual K-1-class instance the v3.6.4 cli.ts closure didn't
    // cover). Pre-fix: when user omitted `args.model` and the embed-db
    // was built with `bge`, we opened the DB as `bge` (correct via admitted
    // configuration discovery) but loaded the embedder as `multilingual` (the default that
    // `loadEmbedder(undefined)` resolves to). Result: query vector built
    // in `multilingual` vector space but similarity computed against
    // `bge` chunks — silent garbage output with response still reporting
    // `model: "bge"`. HNSW path had `assertHnswModelMatchesEmbedder`
    // which converted this to an error for HNSW, but brute-force cosine
    // and HyDE silent-passed. Now we load embedder via `model.alias`
    // (already resolved + honored above).
    const embedder = await loadEmbedder(model.alias);
    const [qVec] = await embedder.embed([embedText]);
    if (!qVec) throw new Error("Embedder returned no vectors for the query");
    // Capture request authority only after the potentially slow model load.
    // Terminal egress keys the physical UUID plus ranked source receipts, not
    // the whole-database mutation epoch (indexing an unrelated note must not
    // fail the route).
    const searchGeneration = db.captureGenerationIdentity();
    total = db.totalChunks();
    if (total === 0) {
      assertEmbedSearchGenerationStillCurrent(db, searchGeneration, []);
      return { query: args.query, method: "embeddings-cosine", model: model.alias, total_chunks: 0, matches: [] };
    }
    // v2.0.0-beta.2 P0 fix: filter excluded paths from the embedding-index
    // hits BEFORE returning. The persistent .embed.db is built once and may
    // contain entries for paths now excluded by --exclude-glob / --read-paths
    // (added between build-embeddings and serve, or between two serve runs).
    // Pre-fix, those entries leaked through `text_preview` and `rel_path`,
    // bypassing the privacy contract — same shape as the writeNote bug.
    // We over-fetch by 2× to keep top-K stable when many hits get filtered.
    const overFetch = limit * 2;
    let rawHits: EmbedReceiptSearchHit[];
    let hnswResultsToReceiptHits: typeof import("../hnsw.js").hnswResultsToReceiptHits | null = null;
    if (hnsw && hnsw.health?.hnswUsable !== false) {
      ({ hnswResultsToReceiptHits } = await import("../hnsw.js"));
    }
    if (watcherSemanticRouteIsQuarantined(watcherHealth)) {
      throw new Error(SEMANTIC_ROUTE_QUARANTINED);
    }
    const healthyHnsw = selectUsableHnswContext(hnsw);
    // Health is necessary but not sufficient: another process can advance the
    // same EmbedDb after this server prepared its in-memory graph. A mismatched
    // graph is never queried; authoritative SQLite cosine is the fallback.
    const usableHnsw =
      healthyHnsw && hnswContextMatchesEmbedDbGeneration(healthyHnsw, searchGeneration) ? healthyHnsw : null;
    if (usableHnsw) {
      // v3.6.2 HN-4 — verify the search-time embedder model matches the
      // model the HNSW index was built with. Different models → different
      // vector spaces → cosine returns garbage. CRIT-1 fixed the build
      // side; this is the corresponding search-side guard.
      assertHnswModelMatchesEmbedder(embedder.model.alias, usableHnsw.modelAlias);
      // v2.13.0 — HNSW approximate nearest-neighbor path. We over-fetch more
      // than brute-force because HNSW can occasionally miss a true
      // nearest neighbor AND because the privacy filter pares down the pool.
      // v3.8.0-rc.9 R-10 — bumped multiplier from ×2 → ×3 (effective 4× →
      // 6× limit) to reduce under-return when many embed-db entries are
      // excluded by --exclude-glob / --read-paths.
      // v3.9.0-rc.3 R-10 — adaptive refill loop. Closes the ">66% excluded"
      // under-return class that rc.9's static multiplier could not fully
      // solve. See `adaptiveHnswRefill` for the algorithm.
      // Native graph cardinality, not sidecar metadata, bounds adaptive refill.
      // A partial/malformed rowsByLabel map must not remain a recall or query-
      // amplification authority now that current EmbedDb hydration owns labels.
      const maxLabels = Math.max(usableHnsw.index.size, 1);
      const initialK = Math.min(Math.max(overFetch * 3, 50), maxLabels);
      if (!hnswResultsToReceiptHits) {
        throw new Error("HNSW helper unavailable for a healthy prepared route");
      }
      const folderPrefix = args.folder ? `${stripTrailingSlashes(args.folder)}/` : null;
      rawHits = adaptiveHnswRefill({
        initialK,
        maxLabels,
        limit,
        searchKnn: (k) =>
          usableHnsw.index.searchKnn(qVec, k, usableHnsw.ef !== undefined ? { ef: usableHnsw.ef } : undefined),
        filter: (labels, distances) => {
          // The persisted HNSW sidecar is only a graph/bootstrap artifact. Its
          // preview metadata is not an egress authority: hydrate every native
          // label from the currently-open EmbedDb so missing, orphaned, or
          // quarantined rows disappear and each surviving hit carries the
          // source-state receipt committed with its bytes.
          const hydratedRows = db.getSearchRowsByIds(labels);
          let h = hnswResultsToReceiptHits({ labels, distances }, hydratedRows);
          if (folderPrefix) h = h.filter((row) => row.rel_path.startsWith(folderPrefix));
          h = h.filter((row) => row.score >= minScore);
          // Privacy filter applied here too so the refill loop's "did we
          // get enough?" check is accurate. The downstream filter then
          // re-applies (idempotent — already-filtered hits pass through).
          // v3.10.0-rc.22 (audit M8) — via the shared, unit-tested helper.
          return filterExcludedEmbedHits(h, (p) => vault.isExcluded(p));
        }
      });
    } else {
      rawHits = db.searchWithReceipts(qVec, overFetch, { folder: args.folder, minScore });
    }
    // v3.10.0-rc.22 (audit M8) — terminal privacy filter via the shared,
    // unit-tested helper (was an inline `.filter` the security test only
    // reimplemented, never exercised).
    const stringAdmittedHits = filterExcludedEmbedHits(rawHits, (p) => vault.isExcluded(p));
    const hits = await filterLiveVaultHits(
      vault,
      stringAdmittedHits,
      (hit) => hit.rel_path,
      limit,
      (hit) => hit,
      (receipts) => db.currentSourceReceiptMask(receipts)
    );
    // Live-vault validation awaits filesystem work, so a watcher or another
    // process can replace the physical database or reindex a ranked source.
    // Unrelated-note epoch bumps are not a mixed-generation failure.
    assertEmbedSearchGenerationStillCurrent(db, searchGeneration, stringAdmittedHits);
    const matches: EmbedHit[] = hits.map((h) => {
      const match: EmbedHit = {
        path: h.rel_path,
        title: stripMd(path.basename(h.rel_path)),
        score: Math.round(h.score * 10000) / 10000,
        snippet: h.text_preview.slice(0, 240),
        chunk_index: h.chunk_index,
        line_start: h.line_start,
        line_end: h.line_end,
        kind: h.kind
      };
      embedHitReceipts.set(match, {
        rel_path: h.rel_path,
        kind: h.kind,
        indexed_mtime_ms: h.indexed_mtime_ms,
        indexed_revision: h.indexed_revision
      });
      return match;
    });
    return {
      query: args.query,
      method: "embeddings-cosine",
      model: model.alias,
      total_chunks: total,
      matches,
      ...(usedHyde ? { hyde: true } : {})
    };
  } finally {
    await db.closeAndRelease();
  }
}

// ─── obsidian_search (v2.0 beta — hybrid RRF over BM25 + TF-IDF + embeddings)
// Single umbrella tool that fuses every available retrieval signal via
// Reciprocal Rank Fusion (Cormack et al, 2009). Gracefully degrades:
//   - All 3 signals available → fuse all 3
//   - No FTS5 (`--persistent-index` not passed) → TF-IDF + embeddings (or just TF-IDF)
//   - No embeddings (`build-embeddings` not run) → BM25 + TF-IDF
//   - Only TF-IDF → falls back to TF-IDF-only ranking
// Each signal contributes equally; v2.0 ships hardcoded RRF with k=60 per
// the architecture decision. Future v2.1 may add `--rrf-weights` flag.
//
// Note-level fusion: BM25 + embeddings return chunk hits; we collapse to the
// best chunk per note before fusing. The chunk_index from the highest-ranked
// chunk hit is preserved on the response so the agent can scroll to the
// right paragraph.

/**
 * One row of the fused {@link searchHybrid} response.
 *
 * Exposes `per_signal` for full observability — agents can see *which*
 * retrieval signal contributed (BM25 / TF-IDF / embeddings) and at what
 * rank/score, which is critical for debugging recall regressions and for
 * explaining results to end users.
 */
/**
 * v3.11.6 (S-5) — per-hit ranking EXPLANATION, attached to a {@link SearchHybridHit}
 * ONLY when the search was called with `explain: true`. It makes every re-rank
 * stage's contribution — and the rank MOVEMENT it caused — visible, so you can
 * see WHY a hit landed where it did and, crucially, whether the opt-in
 * `--recency-weight` / `--feedback-weight` stages actually changed the order
 * (both were previously evidence-poor: the response showed the final order but
 * never which stage produced it). Every field is a score / rank / age only — no
 * note content beyond what the hit already carries (privacy-safe). Ranks are
 * 0-based positions in the fused candidate list at each stage boundary.
 */
export interface SearchHitExplain {
  /** RRF-fused rank + score right after Reciprocal Rank Fusion, BEFORE any re-rank stage. The three ranker arms that fed it live in the hit's `per_signal`. */
  rrf: { rank: number; score: number };
  /** Wikilink graph-boost (v2.3.0): in-degree among the fused top-K. `score_delta` is 0 — in_degree breaks equal RRF totals and is not added to the fused score. Present only when graph-boost ran AND this hit has nonzero candidate-set in-degree. */
  graph_boost?: { in_degree: number; score_delta: number };
  /** Cross-encoder reranker (v2.9.0): the reranker score + rank before/after the rerank re-sort. Present only when a reranker ran and scored this hit. */
  reranker?: { score: number; rank_before: number; rank_after: number };
  /** Opt-in recency re-rank (`--recency-weight`): the note's age + recency score + rank before/after. Present only when recency re-rank was active AND the note's mtime was stattable (a path deleted mid-flight contributes recency 0 and is omitted here); `rank_before === rank_after` means recency did NOT move this hit. */
  recency?: { age_days: number; recency_score: number; rank_before: number; rank_after: number };
  /** Opt-in closed-loop feedback re-rank (`--feedback-weight`): the note's feedback score + rank before/after. Present only when feedback re-rank was active; `rank_before === rank_after` means feedback did NOT move this hit. */
  feedback?: { feedback_score: number; rank_before: number; rank_after: number };
  /** Final 0-based rank of this hit in the returned `matches`. */
  final_rank: number;
}

export interface SearchHybridHit {
  /** Vault-relative path of the matching note (or `path#chunk` for `granularity: "block"`). */
  path: string;
  /** Stripped basename for display (`.md` or `.pdf` removed per `kind`). */
  title: string;
  /** Fused RRF score (sum of 1/(k+rank) terms across signals). */
  score: number;
  /** Snippet from whichever signal produced the best chunk hit. */
  snippet: string;
  /**
   * Zero-based fusion-key chunk. At `granularity: "block"` this is the sibling
   * BM25/embeddings index, or `0` when only TF-IDF named the note. Omitted at
   * note granularity when no BM25/embeddings chunk supplied it. Not a TF-IDF span.
   */
  chunk_index?: number;
  /** One-based source line start, omitted when no chunk-level signal supplied it. */
  line_start?: number;
  /** One-based source line end, omitted when no chunk-level signal supplied it. */
  line_end?: number;
  /**
   * v2.8.0 — content-source kind. Lets agents distinguish markdown notes
   * from PDF chunks when both are indexed. Defaults to "md" for backward
   * compatibility (legacy DBs and TF-IDF hits have no kind metadata).
   */
  kind: "md" | "pdf";
  /** Per-signal observability — which signals contributed at what rank/score. */
  per_signal: {
    bm25?: { rank: number; score: number };
    tfidf?: { rank: number; score: number };
    embeddings?: { rank: number; score: number };
  };
  /**
   * v2.9.0 — cross-encoder reranker score in [0, 1] (sigmoid of the model's
   * relevance logit). Present only when the server was started with
   * `--enable-reranker` AND this hit was within the reranker's top-N
   * candidate set (default 50). Higher = more relevant. Compare across
   * results within the same response, NOT across queries (the absolute
   * value depends on the query).
   */
  reranker_score?: number;
  /**
   * v3.10 — whole days since the note's current on-disk `mtime` (freshness
   * signal for forgetting-aware recall; never negative). Computed by statting
   * the final hit paths, so it reflects the live file mtime, not the possibly-
   * lagging indexed mtime in FTS5/embed-db `source_state`. Omitted (along with
   * `stale`) only when the stat fails — e.g. the file was deleted between
   * fusion and response assembly (fail-soft, never throws).
   */
  age_days?: number;
  /**
   * v3.10 — `true` when `age_days >= DEFAULT_STALE_DAYS` (365). Lets an agent
   * flag a recalled fact as potentially out-of-date instead of presenting it
   * as current (the Memora stale-memory-reuse frontier). Read-only signal —
   * does NOT reorder results (opt-in recency re-ranking is a separate flag).
   */
  stale?: boolean;
  /**
   * v3.11.6 (S-5) — per-stage ranking explanation. Present ONLY when the search
   * was called with `explain: true`. See {@link SearchHitExplain}.
   */
  explain?: SearchHitExplain;
}

interface HybridHitGenerationReceipts {
  bm25?: FtsSourceReceipt;
  embeddings?: EmbedSourceReceipt;
}

interface PersistedSourceReceipt {
  rel_path: string;
  kind: "md" | "pdf";
  indexed_mtime_ms: number;
  indexed_revision: number;
}

type CurrentSourceReceiptMask = (receipts: readonly PersistedSourceReceipt[]) => boolean[];

// Receipt metadata is deliberately process-private. Public MCP result objects
// retain their established JSON shape, while single- and multi-query
// orchestration can still perform one last generation check after every await.
const hybridHitGenerationReceipts = new WeakMap<SearchHybridHit, HybridHitGenerationReceipts>();

async function openHybridEmbedReceiptReader(
  vault: Vault,
  embedFile: string | null,
  hits: readonly SearchHybridHit[]
): Promise<EmbedReceiptReader | null> {
  const needsReader = hits.some((hit) => hybridHitGenerationReceipts.get(hit)?.embeddings !== undefined);
  if (!needsReader || embedFile === null) return null;
  try {
    const { openEmbedReceiptReader } = await import("../embed-db.js");
    return await openEmbedReceiptReader(embedFile, vault.root);
  } catch {
    return null;
  }
}

/**
 * Envelope returned by {@link searchHybrid}.
 *
 * `signals_used` tells the agent which rankers actually fired (BM25 needs
 * `--persistent-index`; embeddings needs `build-embeddings`). `signal_errors`
 * surfaces failed-but-attempted rankers so an empty `matches[]` can be
 * distinguished from "all rankers crashed".
 */
/** Strict TF-IDF floor: what a normal hybrid search prunes weak matches at. */
export const HYBRID_TFIDF_FLOOR = 0.05;
/** Recall-fallback floor. Deliberately NOT 0: `min_score: 0` admits the entire
 *  corpus over `fanOutK`, which re-reads and hashes every admitted note — about
 *  2.2 GiB of work for one authenticated fan-out request. A lower floor recovers
 *  the near-miss matches without turning an empty result into a vault scan. */
export const HYBRID_TFIDF_RECALL_FLOOR = 0.01;

/** How `searchHybrid` treats an empty strict result.
 *  - `auto` (default): run strict; if the RESPONSE is empty and no ranker
 *    errored, run once more at the recall floor.
 *  - `strict`: never relax. `searchHybridMulti` passes this for every phrasing,
 *    because relaxing per phrasing lets a previously-empty phrasing reorder an
 *    already-successful search — the decision belongs after the outer fusion.
 *  - `relaxed`: the second pass itself. Terminal: it never recurses. */
export type HybridRecallMode = "auto" | "strict" | "relaxed";

export interface SearchHybridResponse {
  /** Echo of the input query. */
  query: string;
  /** Always `"rrf"` in v3.x — present as a versioned discriminator. */
  method: "rrf";
  /** RRF constant `k` (60 per Cormack 2009; documented for transparency). */
  k: number;
  /** Which rankers contributed to the fused result. */
  signals_used: ("bm25" | "tfidf" | "embeddings")[];
  /** v2.0.0-beta.2: per-signal failure reasons. Pre-fix, ranker exceptions
   *  were silently swallowed (only stderr-logged). The MCP response just
   *  showed `signals_used: []` with `matches: []` — caller couldn't tell
   *  "no hits" from "all rankers crashed". Now any catch'ed exception
   *  surfaces here as a string so agents can reason about reliability.
   *  v2.9.0 added `reranker` for cross-encoder failure surfacing. */
  signal_errors?: { bm25?: string; tfidf?: string; embeddings?: string; reranker?: string };
  /** Present ONLY when the strict pass returned nothing and a recall pass ran.
   *  A caller must be able to tell a strict hit from a relaxed one: these
   *  matches cleared a lower TF-IDF floor than a normal search applies. */
  recall_fallback?: { applied: true; tfidf_min_score: number };
  /** v3.10.0-rc.13 — reranker outcome, present ONLY when a cross-encoder was
   *  requested (`--enable-reranker` / `ctx.reranker`). `{applied:true, pairs:N}`
   *  when it re-scored N candidates; `{applied:false, reason}` when requested but
   *  it didn't run — `reason` mirrors `signal_errors.reranker` on a load/download
   *  failure, or notes there were no candidates. Closes the v3.9.1 bug-report
   *  Issue 9 (reranker silently fell back to RRF with no way to tell whether it
   *  was downloading, failed, or disabled). The stderr lifecycle log
   *  (`reranker '<alias>' loading…` / `loaded; reranked N pairs`) is the
   *  serve-side companion. */
  reranked?: { applied: boolean; pairs?: number; reason?: string };
  total_candidates: number;
  matches: SearchHybridHit[];
}

/**
 * Re-admit final hybrid objects immediately before a public return. This is
 * later than ranker/frontmatter/freshness awaits, so a source replaced during
 * orchestration cannot carry an older persisted snippet into the response.
 *
 * @param vault - Live vault whose current generation is authoritative.
 * @param hits - Fully assembled single- or multi-query hits.
 * @returns Current regular-file hits with every internal receipt matched.
 */
async function filterCurrentHybridHits(
  vault: Vault,
  hits: readonly SearchHybridHit[],
  ftsIndex: FtsIndex | null,
  embedReceiptReader: EmbedReceiptReader | null
): Promise<SearchHybridHit[]> {
  const verdicts = new Map<string, Promise<boolean>>();
  const verdictFor = (hit: SearchHybridHit): Promise<boolean> => {
    const receipts = hybridHitGenerationReceipts.get(hit);
    // Run mandatory-receipt admission before consulting the per-path cache:
    // a TF-IDF-only hit and a persisted hit with a lost WeakMap association
    // can otherwise share the same undefined-receipt cache key.
    if (
      hit.per_signal.bm25 &&
      (receipts?.bm25 === undefined ||
        receipts.bm25.rel_path !== hit.path ||
        receipts.bm25.kind !== hit.kind ||
        !Number.isFinite(receipts.bm25.indexed_mtime_ms) ||
        !Number.isSafeInteger(receipts.bm25.indexed_revision))
    ) {
      return Promise.resolve(false);
    }
    if (
      hit.per_signal.embeddings &&
      (receipts?.embeddings === undefined ||
        receipts.embeddings.rel_path !== hit.path ||
        receipts.embeddings.kind !== hit.kind ||
        !Number.isFinite(receipts.embeddings.indexed_mtime_ms) ||
        !Number.isSafeInteger(receipts.embeddings.indexed_revision))
    ) {
      return Promise.resolve(false);
    }
    const key =
      `${hit.path}\0${String(receipts?.bm25?.indexed_mtime_ms)}:${String(receipts?.bm25?.indexed_revision)}` +
      `\0${String(receipts?.embeddings?.indexed_mtime_ms)}:${String(receipts?.embeddings?.indexed_revision)}`;
    const cached = verdicts.get(key);
    if (cached) return cached;
    const verdict = (async () => {
      if (vault.isExcluded(hit.path)) return false;
      try {
        const live = await vault.stat(hit.path);
        if (!live.isFile) return false;
        for (const receipt of [receipts?.bm25, receipts?.embeddings]) {
          if (
            receipt !== undefined &&
            (!Number.isFinite(receipt.indexed_mtime_ms) || live.mtimeMs !== receipt.indexed_mtime_ms)
          ) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    })();
    verdicts.set(key, verdict);
    return verdict;
  };
  const admitted = await Promise.all(hits.map(async (hit) => ((await verdictFor(hit)) ? hit : null)));
  const liveHits = admitted.filter((hit): hit is SearchHybridHit => hit !== null);

  // All live filesystem awaits are complete. Validate each store's receipts in
  // one synchronous SQLite snapshot, then return without another await. This
  // linearizes same-mtime reindex/quarantine/delete mutations against egress.
  const ftsEntries = liveHits.flatMap((hit) => {
    const receipt = hybridHitGenerationReceipts.get(hit)?.bm25;
    return receipt ? [{ hit, receipt }] : [];
  });
  const embedEntries = liveHits.flatMap((hit) => {
    const receipt = hybridHitGenerationReceipts.get(hit)?.embeddings;
    return receipt ? [{ hit, receipt }] : [];
  });
  let ftsMask: boolean[];
  let embedMask: boolean[];
  try {
    if (ftsEntries.length > 512 || embedEntries.length > 512) return [];
    ftsMask =
      ftsEntries.length > 0 && ftsIndex ? ftsIndex.currentSourceReceiptMask(ftsEntries.map((e) => e.receipt)) : [];
    embedMask =
      embedEntries.length > 0 && embedReceiptReader
        ? embedReceiptReader.currentSourceReceiptMask(embedEntries.map((e) => e.receipt))
        : [];
  } catch {
    return liveHits.filter((hit) => {
      const receipts = hybridHitGenerationReceipts.get(hit);
      return receipts?.bm25 === undefined && receipts?.embeddings === undefined;
    });
  }
  const stale = new Set<SearchHybridHit>();
  ftsEntries.forEach(({ hit }, index) => {
    if (ftsMask[index] !== true) stale.add(hit);
  });
  embedEntries.forEach(({ hit }, index) => {
    if (embedMask[index] !== true) stale.add(hit);
  });
  return liveHits.filter((hit) => !stale.has(hit));
}

/**
 * Hybrid retrieval — fuses BM25 + TF-IDF + ML embeddings via Reciprocal Rank
 * Fusion (Cormack et al, 2009). The recommended search entry point.
 *
 * **Most agents should call this** rather than the single-ranker variants
 * ({@link searchText}, {@link semanticSearch}, {@link embeddingsSearch})
 * because the umbrella auto-detects which signals are available and produces
 * consistent recall across user setups. Gracefully degrades:
 * - All 3 signals → fuse all 3
 * - No FTS5 (no `--persistent-index`) → TF-IDF + embeddings (or just TF-IDF)
 * - No embeddings (no `build-embeddings`) → BM25 + TF-IDF
 * - Only TF-IDF → fall back to TF-IDF-only ranking
 *
 * Two Obsidian-specific signal layers ride on top of RRF:
 * - **Wikilink graph-boost** (v2.3.0): break equal RRF-score ties by counting
 *   how many other fused candidates link to each one. Wikilinks are the
 *   differentiating Obsidian primitive; no cross-project uniqueness is implied.
 * - **Cross-encoder reranker** (v2.9.0, opt-in): re-score top-N candidates
 *   with a BGE-style cross-encoder. ~30-50ms / query overhead on M1 CPU.
 *
 * @param vault - The vault to search.
 * @param args - `query` is required + non-empty. `limit` defaults to 10.
 *   `min_signals` (default 1) requires that many rankers fired for a hit.
 *   `granularity: "note"` (default) collapses to best chunk per note (fused by
 *   path — unaffected by chunking differences); `"block"` keeps each chunk
 *   distinct (fused by `path#chunk_index`). NB for notes WITH frontmatter the
 *   embeddings ranker chunks the body while BM25 chunks the full content, so a
 *   `block` chunk INDEX may not denote the same span across the two rankers —
 *   prefer the default `note` granularity for frontmatter-heavy vaults (audit M1).
 *   `graph_boost` defaults to `true`.
 * @param ctx - Server-side context: `ftsIndex` (nullable), `embedFile`
 *   (prepared startup path or `null` when unavailable), optional `reranker` config, optional
 *   `rerankerOverride` (test injection point), optional `hnsw` context for
 *   accelerated k-NN.
 * @returns A {@link SearchHybridResponse} with sorted `matches`, observability
 *   in `signals_used` / `signal_errors`, and per-hit `per_signal` breakdown.
 * @throws {TypeError} If a non-null `ctx.embedFile` does not end exactly in
 *   `.embed.db`; admission runs before vault or index filesystem I/O.
 * @throws {Error} If `query` is empty / whitespace-only.
 * @example
 * ```ts
 * const result = await searchHybrid(
 *   vault,
 *   { query: "RAG hybrid retrieval", limit: 10, folder: "Reference" },
 *   { ftsIndex, embedFile: "/path/to/vault.embed.db" }
 * );
 * for (const hit of result.matches) {
 *   console.log(hit.path, hit.score, hit.per_signal);
 * }
 * console.log("Rankers fired:", result.signals_used);
 * ```
 */
/**
 * Strip a trailing `#<digits>` chunk suffix from a fused search id.
 * A literal `#` inside the filename is kept (`C# Notes.md#3` → `C# Notes.md`).
 * `lastIndexOf("#")` would turn unsuffixed `C# Notes.md` into `C`.
 */
function splitChunkSuffix(id: string): { path: string; chunk?: number } {
  const match = /#(\d+)$/.exec(id);
  if (match === null || match.index === 0 || match[1] === undefined) return { path: id };
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isInteger(parsed) || parsed < 0) return { path: id };
  return { path: id.slice(0, match.index), chunk: parsed };
}

function stripChunkSuffix(id: string): string {
  return splitChunkSuffix(id).path;
}

function vaultPathOfHit(id: string, granularity: "note" | "block"): string {
  return granularity === "block" ? stripChunkSuffix(id) : id;
}

/**
 * v3.10.0-rc.8 — prune excluded paths from a fused ranking list, at the
 * fusion-stage source. Defense-in-depth parity with the rc.18 L-HYB-1
 * response-build guard: the fusion-stage consumers of the fused list
 * (graph-boost reads candidate CONTENT via `readNote`; recency stats candidate
 * mtime) run before that terminal guard, and this keeps them excluded-free even
 * if a future ranker arm forgets its own per-arm filter.
 *
 * Pure (the `isExcluded` predicate is injected) and granularity-aware: for
 * `"block"` ids of the form `path#<digits>`, the numeric chunk suffix is stripped
 * before the membership test — matching graph-boost / response-build
 * `stripChunkSuffix` so a literal `#` in the filename is not treated as a chunk.
 *
 * @param hits - fused ranking entries (each carries an `id` = path or `path#chunk`).
 * @param isExcluded - returns true if a vault-relative path is excluded (`vault.isExcluded`).
 * @param granularity - `"note"` (id IS the path) or `"block"` (id is `path#chunk`).
 * @returns a new array with excluded-path entries removed (order preserved).
 */
export function pruneExcludedHits<T extends { id: string }>(
  hits: T[],
  isExcluded: (relPath: string) => boolean,
  granularity: "note" | "block"
): T[] {
  return hits.filter((h) => !isExcluded(vaultPathOfHit(h.id, granularity)));
}

/**
 * v3.10.0-rc.22 (audit M8) — pure privacy filter for embed-search hits; the
 * `embeddingsSearch` sibling of {@link pruneExcludedHits}. Drops rows whose
 * `rel_path` is excluded by the injected predicate (`vault.isExcluded`). Embed
 * hits carry a bare `rel_path` (no `#chunk` suffix), so — unlike
 * `pruneExcludedHits` — there's no id-splitting.
 *
 * Extracted so the actual filter `embeddingsSearch` applies (it ran inline at
 * two sites: the HNSW refill path + the brute-force path) is unit-testable
 * WITHOUT loading the ML embedder the function needs to encode a query. Before
 * rc.22 the security test "reimplemented" this filter inline and never exercised
 * the real code path — a vacuous (theater) test that would have passed even if
 * `embeddingsSearch` had dropped its guard.
 *
 * @param hits - embed-search rows (each carries a vault-relative `rel_path`).
 * @param isExcluded - true if a vault-relative path is excluded.
 * @returns a new array with excluded-path rows removed (order preserved).
 */
export function filterExcludedEmbedHits<T extends { rel_path: string }>(
  hits: T[],
  isExcluded: (relPath: string) => boolean
): T[] {
  return hits.filter((h) => !isExcluded(h.rel_path));
}

/**
 * Re-admit persisted search rows against the live vault before their stored
 * snippets or previews can leave the process. A row may have been public when
 * it was indexed but now resolve through an in-vault symlink to a hidden or
 * reserved path. String-only filtering cannot detect that identity change.
 *
 * Admission is bounded to 16 concurrent stats, preserves ranking order, caches
 * duplicate-path verdicts, and stops once `limit` admitted rows are collected.
 * Missing, unstatable, excluded, physically hidden, or non-regular-file paths
 * fail closed. Persisted callers additionally supply `receiptOf` and one
 * synchronous `currentReceiptMask`; those rows are admitted only when their
 * mtime matches the live file and the store still validates the same monotonic
 * source revision after every awaited stat has completed.
 *
 * @param vault - Vault whose current lexical and physical policy is authoritative.
 * @param hits - Ranked persisted-index rows to validate.
 * @param pathOf - Extracts a bare vault-relative path from one row.
 * @param limit - Maximum admitted rows to return.
 * @param receiptOf - Optional persisted-generation receipt extractor.
 * @param currentReceiptMask - Mandatory terminal batch validator when receipts are supplied.
 * @returns Admitted rows in their original ranking order.
 * @example
 * ```ts
 * const publicHits = await filterLiveVaultHits(vault, rows, (row) => row.rel_path, 10);
 * ```
 */
export async function filterLiveVaultHits<T>(
  vault: Vault,
  hits: readonly T[],
  pathOf: (hit: T) => string,
  limit = hits.length,
  receiptOf?: (hit: T) => PersistedSourceReceipt | undefined,
  currentReceiptMask?: CurrentSourceReceiptMask
): Promise<T[]> {
  if (limit <= 0 || hits.length === 0) return [];
  const verdicts = new Map<string, Promise<boolean>>();
  const candidates = hits.map((hit) => ({
    hit,
    relPath: pathOf(hit),
    receipt: receiptOf?.(hit)
  }));
  const admitted: Array<(typeof candidates)[number]> = [];
  const batchSize = 16;

  const admit = (relPath: string, receipt: PersistedSourceReceipt | undefined): Promise<boolean> => {
    const verdictKey = receiptOf
      ? `${relPath}\0${String(receipt?.kind)}:${String(receipt?.indexed_mtime_ms)}:${String(receipt?.indexed_revision)}`
      : relPath;
    const cached = verdicts.get(verdictKey);
    if (cached) return cached;
    const verdict = (async () => {
      if (vault.isExcluded(relPath)) return false;
      if (
        receiptOf &&
        (receipt === undefined ||
          receipt.rel_path !== relPath ||
          (receipt.kind !== "md" && receipt.kind !== "pdf") ||
          !Number.isFinite(receipt.indexed_mtime_ms) ||
          !Number.isSafeInteger(receipt.indexed_revision))
      ) {
        return false;
      }
      try {
        const stat = await vault.stat(relPath);
        return stat.isFile && (!receiptOf || stat.mtimeMs === receipt?.indexed_mtime_ms);
      } catch {
        return false;
      }
    })();
    verdicts.set(verdictKey, verdict);
    return verdict;
  };

  for (let offset = 0; offset < candidates.length && admitted.length < limit; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    const batchVerdicts = await Promise.all(batch.map(({ relPath, receipt }) => admit(relPath, receipt)));
    for (let i = 0; i < batch.length && admitted.length < limit; i += 1) {
      const candidate = batch[i];
      if (candidate !== undefined && batchVerdicts[i] === true) admitted.push(candidate);
    }
  }
  if (!receiptOf) return admitted.map(({ hit }) => hit);
  if (!currentReceiptMask) return [];
  const receipts = admitted.map(({ receipt, relPath }) => (receipt?.rel_path === relPath ? receipt : undefined));
  if (receipts.some((receipt) => receipt === undefined)) return [];
  if (receipts.length > 512) return [];
  try {
    const mask = currentReceiptMask(receipts as PersistedSourceReceipt[]);
    return admitted.filter((_candidate, index) => mask[index] === true).map(({ hit }) => hit);
  } catch {
    return [];
  }
}

/**
 * Query the persistent FTS index, then re-admit every over-fetched candidate
 * against the current lexical and physical vault policy before returning it.
 *
 * @param vault - Vault whose current visibility policy is authoritative.
 * @param idx - Open persistent FTS index.
 * @param args - Query, optional filters, parsed lower mtime bound and result cap.
 * @returns Live public regular-file hits in their original BM25 order.
 * @example
 * ```ts
 * const hits = await searchLiveFts(vault, ftsIndex, { query: "retrieval", limit: 10 });
 * ```
 */
export async function searchLiveFts(
  vault: Vault,
  idx: FtsIndex,
  args: { query: string; folder?: string; tag?: string; sinceMtimeMs?: number; limit?: number }
): Promise<FtsSearchHit[]> {
  const userLimit = args.limit ?? 25;
  // v2.0.0-beta.2 P0 — the persistent DB may retain rows that became
  // private after indexing. Over-fetch, then apply both lexical and live
  // physical admission before a stored snippet leaves the process.
  const rawMatches = idx.searchWithReceipts(args.query, {
    limit: userLimit * 2,
    folder: args.folder,
    tag: args.tag,
    sinceMtimeMs: args.sinceMtimeMs
  });
  const admittedMatches = await filterLiveVaultHits(
    vault,
    rawMatches.filter((match) => !vault.isExcluded(match.rel_path)),
    (match) => match.rel_path,
    userLimit,
    (match) => match,
    (receipts) => idx.currentSourceReceiptMask(receipts)
  );
  return admittedMatches.map((match) => ({
    rel_path: match.rel_path,
    chunk_index: match.chunk_index,
    line_start: match.line_start,
    line_end: match.line_end,
    snippet: match.snippet,
    score: match.score,
    kind: match.kind
  }));
}

/**
 * Read one stored FTS chunk only while its current source is still a public
 * regular file. Every refusal uses the resource's non-oracular not-found form.
 *
 * @param vault - Vault whose live lexical and physical policy is authoritative.
 * @param idx - Open persistent FTS index containing the chunk.
 * @param relPath - Decoded vault-relative source path.
 * @param chunkIndex - Zero-based chunk position within the source.
 * @returns The stored chunk payload with source path and line receipt.
 * @throws {Error} If the path is invalid, excluded, stale, non-regular or absent from the index.
 * @example
 * ```ts
 * const chunk = await readLiveFtsChunk(vault, ftsIndex, "Notes/Retrieval.md", 0);
 * ```
 */
export async function readLiveFtsChunk(
  vault: Vault,
  idx: FtsIndex,
  relPath: string,
  chunkIndex: number
): Promise<{ rel_path: string; chunk_index: number; line_start: number; line_end: number; content: string }> {
  const notFound = (): Error => new Error(`Chunk not found: ${relPath}#${chunkIndex}`);
  // v3.7.20 R-9 — reject traversal/absolute input before consulting FTS5,
  // while retaining the resource's non-oracular not-found response.
  try {
    vault.resolveInside(relPath);
  } catch {
    throw notFound();
  }
  // v2.0.0-beta.2 P0 — stale index rows never bypass current user filters.
  if (vault.isExcluded(relPath)) throw notFound();
  // Read the receipt-bound row before the live stat. FtsIndex excludes
  // orphaned/quarantined rows; the exact mtime comparison below then prevents
  // retained bytes from a previous regular-file generation leaving the
  // process while a watcher or fail-soft bulk refresh has not converged.
  const chunk = idx.getChunkWithReceipt(relPath, chunkIndex);
  if (!chunk) throw notFound();
  try {
    const stat = await vault.stat(relPath);
    if (!stat.isFile || stat.mtimeMs !== chunk.indexed_mtime_ms) throw notFound();
    if (!idx.isCurrentSourceReceipt(relPath, chunk.kind, chunk.indexed_mtime_ms, chunk.indexed_revision)) {
      throw notFound();
    }
  } catch {
    throw notFound();
  }
  return {
    rel_path: relPath,
    chunk_index: chunkIndex,
    line_start: chunk.line_start,
    line_end: chunk.line_end,
    content: chunk.content
  };
}

/** v3.10 (rc.10) — a scalar a frontmatter filter can match against. */
export type FrontmatterFilterScalar = string | number | boolean;
/** v3.10 (rc.10) — one filter value: a scalar, or an array of scalars (OR-semantics). */
export type FrontmatterFilterValue = FrontmatterFilterScalar | FrontmatterFilterScalar[];

/**
 * v3.10 (rc.10) — case-insensitive-for-strings, strict-for-number/boolean scalar
 * equality. Strings compare case- and whitespace-insensitively (frontmatter is
 * human-authored — `Active` should match `active`); numbers/booleans compare
 * strictly. Mixed types never match (`"1"` ≠ `1`).
 */
function frontmatterScalarEq(a: unknown, b: FrontmatterFilterScalar): boolean {
  // v3.11.0-rc.9 (audit re-verify sibling of rc.8 DQL nfcLower) — NFC-fold both
  // operands so an NFC `filter_frontmatter` value matches an NFD-on-disk value
  // (a note can hold either form); case-insensitive matches the prior `.toLowerCase()` contract.
  if (typeof b === "string") return typeof a === "string" && nfcLower(a.trim()) === nfcLower(b.trim());
  return a === b; // number / boolean — strict
}

/**
 * v3.10 (rc.10) — does a single note frontmatter value satisfy one filter value?
 * Handles the four shapes intuitively:
 * - note scalar vs filter scalar → equality
 * - note scalar vs filter array  → note ∈ filter (OR)
 * - note array  vs filter scalar → filter ∈ note (membership, e.g. `tags`)
 * - note array  vs filter array  → non-empty intersection (any-of)
 */
function frontmatterValueMatches(have: unknown, want: FrontmatterFilterValue): boolean {
  const wants = Array.isArray(want) ? want : [want];
  const haves = Array.isArray(have) ? have : [have];
  return wants.some((w) => haves.some((h) => frontmatterScalarEq(h, w)));
}

/**
 * v3.10 (rc.10) — does a note's frontmatter satisfy a frontmatter filter?
 *
 * AND across keys (every `key: value` pair must match); per-key matching is
 * scalar-equality or array-membership, with OR over an array filter value
 * (see `frontmatterValueMatches`). A note with NO frontmatter, or missing any filtered
 * key, does NOT match (a filter is a positive assertion — absence ≠ match). Pure
 * + injectable so it's unit-tested directly without spinning up a vault.
 *
 * @example
 * ```ts
 * frontmatterMatches({ status: "Active", tags: ["proj", "x"] }, { status: "active", tags: "proj" }); // true
 * frontmatterMatches({ status: "done" }, { status: "active" }); // false
 * frontmatterMatches(undefined, { status: "active" }); // false (no frontmatter)
 * ```
 */
export function frontmatterMatches(
  frontmatter: Record<string, unknown> | undefined | null,
  filter: Record<string, FrontmatterFilterValue>
): boolean {
  if (!frontmatter) return false;
  for (const [key, want] of Object.entries(filter)) {
    // v3.11.0-rc.10 (H1, external audit) — case/NFC-insensitive KEY lookup. rc.9
    // folded the VALUE side but the KEY was still exact-string (`Status` filter
    // missed `status`, NFC key missed an NFD-on-disk key). Obsidian properties are
    // case-insensitive, so fold the key at lookup time (never destructively at parse).
    const { present, value } = lookupFoldedKey(frontmatter, key);
    if (!present) return false;
    if (!frontmatterValueMatches(value, want)) return false;
  }
  return true;
}

export async function searchHybrid(
  vault: Vault,
  args: Parameters<typeof searchHybridPass>[1],
  ctx: Parameters<typeof searchHybridPass>[2],
  recall: HybridRecallMode = "auto"
): Promise<SearchHybridResponse> {
  const strictResponse = await searchHybridPass(vault, args, ctx, recall === "relaxed" ? "relaxed" : "strict");
  // Recall fallback. The condition is the FINAL response of a complete pass —
  // after `min_signals`, `filter_frontmatter`, the terminal privacy filter and
  // current-generation receipt admission — so a search that found candidates
  // and then correctly rejected every one of them is still empty here and still
  // deserves the second pass. Each pass ends with its own terminal admission,
  // which is why the decision lives in this wrapper and not after that
  // admission inside the pass.
  //
  // Only when NO ranker errored. A caught capacity failure surfaces as an empty
  // ranker, indistinguishable from "nothing matched" at this point; retrying on
  // it would double the walk for a request that is already failing.
  if (recall === "auto" && strictResponse.matches.length === 0 && strictResponse.signal_errors === undefined) {
    return searchHybridPass(vault, args, ctx, "relaxed");
  }
  return strictResponse;
}

async function searchHybridPass(
  vault: Vault,
  args: {
    query: string;
    folder?: string;
    limit?: number;
    min_signals?: number;
    embedding_model?: string;
    /** v2.2.0: "note" (default) returns 1 hit per note, picking the best
     *  chunk; "block" returns each chunk as a distinct hit so you see the
     *  multiple-paragraph case where one note covers a topic in two places. */
    granularity?: "note" | "block";
    /** v2.3.0: post-RRF graph boost — break equal-score ties by counting
     *  how many other fused candidates link to each one. Default true; set
     *  false to disable for diagnostic comparison. */
    graph_boost?: boolean;
    /**
     * v3.10 (rc.10) — optional frontmatter filter. A `{ key: value }` map;
     * a hit is kept only if its note's YAML frontmatter satisfies EVERY pair
     * (AND across keys). Per key, the value matches by scalar-equality
     * (strings case-insensitive) or array-membership, and a filter value may
     * itself be an array for OR — see {@link frontmatterMatches}. A note with
     * no frontmatter, or missing a filtered key, is excluded (a filter is a
     * positive assertion). Absent ⇒ no filtering (byte-identical to pre-3.10).
     * Filtering happens on the fused candidate pool (already excluded-pruned),
     * so a strict filter may return fewer than `limit` hits — that's correct.
     * @example `{ status: "active", type: ["meeting", "decision"] }`
     */
    filter_frontmatter?: Record<string, FrontmatterFilterValue>;
    /**
     * v3.11.6 (S-5) — when true, attach a per-hit {@link SearchHitExplain}
     * breakdown (RRF rank/score, graph-boost, reranker, and the opt-in recency /
     * feedback rank movement) to every returned hit. Diagnostic — adds a small
     * per-hit object and a few `Map`s while ranking. Absent/false ⇒ no `explain`
     * field and zero extra allocation (byte-identical to pre-S-5). Meaningful
     * only on the single-query path (`searchHybridMulti` re-fuses sub-query
     * lists, so per-stage ranks wouldn't map to the final order — it drops it).
     */
    explain?: boolean;
  },
  ctx: {
    /** FTS5 index, if `--persistent-index` is enabled at server start. */
    ftsIndex: FtsIndex | null;
    /**
     * Path to the `.embed.db`, or `null` when capability was unavailable at
     * server preparation time and remains disabled until restart.
     */
    embedFile: string | null;
    /**
     * v2.9.0 — optional cross-encoder reranker config. When set, the top-N
     * hits from RRF (default 50) are re-scored by a BGE-style cross-encoder
     * and re-sorted before truncation. Adds ~30-50ms per query on M1 CPU
     * for a 50-candidate set.
     *
     * `alias` resolves to a `RERANKER_MODELS` entry. `topN` defaults to 50.
     * Lazy-loaded from the local transformers.js cache. Runtime callers are
     * offline-enforced; pre-cache with `enquire-mcp install-model <alias>`.
     * Failures are swallowed and surface
     * via `signal_errors.reranker` so the whole search doesn't break on a
     * model load issue.
     */
    reranker?: { alias?: string; topN?: number };
    /**
     * v2.9.0 — test-only injection point. When set, this pre-loaded
     * reranker is used instead of lazy-loading via `loadReranker(alias)`.
     * Lets unit tests validate the rerank-and-resort plumbing without
     * pulling in the real ML model. Unused in production callers.
     */
    rerankerOverride?: { score(query: string, passages: readonly string[]): Promise<number[]> };
    /**
     * v2.13.0 — optional HNSW context for the embeddings-search arm.
     * When passed, the embedding-side k-NN goes through the in-memory HNSW
     * approximate nearest-neighbor index instead of the O(n) brute-force
     * cosine in EmbedDb.search(). Built on serve start; lives in
     * ServerDeps.hnswContext. Null/undefined → brute-force fallback.
     */
    hnsw?: HnswSearchContext | null;
    /**
     * Semantic-route health for this prepared server generation. False
     * `semanticUsable` has exactly one cause since the per-path quarantine
     * landed: a live watcher event-queue overflow (`LiveWatcherAdmissionLimitError`).
     * Hybrid search then degrades to its coherent lexical signals.
     */
    watcherHealth?: Readonly<{ semanticUsable: boolean }>;
    /**
     * v3.10 (rc.5) — optional opt-in recency re-ranking. When `weight > 0`,
     * the final fused order is re-sorted by a blend of relevance rank and the
     * note's live-mtime recency (see `recencyScore` in staleness.ts). `weight = 0` (or
     * undefined) is a no-op — the default keeps ranking purely relevance-driven.
     * `staleDays` is the recency half-life (the age at which recency = 0.5).
     * `nowMs` pins the age reference for deterministic evidence runs; normal
     * product callers omit it and use one live `Date.now()` per response.
     */
    recency?: { weight: number; staleDays: number; nowMs?: number };
    /**
     * v3.11.0 — optional opt-in closed-loop feedback re-ranking. When `weight > 0`
     * AND `scores` is non-empty, the final fused order is re-sorted by a blend of
     * relevance rank and each note's feedback score (`useful/(useful+notUseful+1)`,
     * from `obsidian_mark_useful` via the `FeedbackStore`). `weight = 0` / empty
     * `scores` is a provable no-op. Applied AFTER recency so a "human said this
     * helped" signal is the final tie-break. `scores` is keyed by relPath.
     */
    feedback?: { weight: number; scores: ReadonlyMap<string, number> };
  },
  recall: "strict" | "relaxed"
): Promise<SearchHybridResponse> {
  if (ctx.embedFile !== null) assertEmbedDbFilePath(ctx.embedFile);
  await vault.ensureExists();
  if (!args.query.trim()) throw new Error("query must not be empty");
  const limit = args.limit ?? 10;
  const minSignals = args.min_signals ?? 1;
  const granularity = args.granularity ?? "note";
  // v3.10 (rc.10) — opt-in frontmatter filter. Normalized to `undefined` when
  // absent/empty so the per-candidate filter block (and its extra readNote) is
  // skipped entirely on the default path ⇒ byte-identical to pre-3.10.
  const fmFilter =
    args.filter_frontmatter && Object.keys(args.filter_frontmatter).length > 0 ? args.filter_frontmatter : undefined;
  // Fan-out per-ranker top-K. Bigger than user's `limit` so RRF has room
  // to surface a doc that's mid-rank in one signal but top in another.
  const fanOutK = Math.max(50, limit * 5);

  // v3.11.6 (S-5) — opt-in per-hit ranking explanation. Each map is populated
  // only when `explain` is on; the default path allocates none of them and adds
  // no per-stage work (every recording site is guarded by the map's presence).
  const explain = args.explain === true;
  const round5 = (n: number): number => Math.round(n * 100000) / 100000;
  const posOf = (arr: readonly { id: string }[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < arr.length; i++) {
      const el = arr[i];
      if (el) m.set(el.id, i);
    }
    return m;
  };
  const exRrf = explain ? new Map<string, { rank: number; score: number }>() : undefined;
  const exGraph = explain ? new Map<string, { in_degree: number; score_delta: number }>() : undefined;
  const exRerank = explain ? new Map<string, { score: number; rank_before: number; rank_after: number }>() : undefined;
  const exRecency = explain
    ? new Map<string, { age_days: number; recency_score: number; rank_before: number; rank_after: number }>()
    : undefined;
  const exFeedback = explain
    ? new Map<string, { feedback_score: number; rank_before: number; rank_after: number }>()
    : undefined;

  const [{ reciprocalRankFusion, RRF_K }, { existsSync }] = await Promise.all([import("../rrf.js"), import("node:fs")]);

  // v2.0.0-beta.2 P1 fix: collect per-signal errors for response-side observability.
  const signalErrors: { bm25?: string; tfidf?: string; embeddings?: string } = {};

  const signalsUsed: ("bm25" | "tfidf" | "embeddings")[] = [];

  // ─── BM25 (FTS5) ────────────────────────────────────────────────────────
  // Note-level: collapse multi-chunk hits to the best rank per note.
  let bm25Ranked: Array<{
    id: string;
    rank: number;
    score: number;
    snippet: string;
    chunk_index?: number;
    line_start?: number;
    line_end?: number;
    /** v2.8.0: content-source kind ("md" | "pdf"). */
    kind: "md" | "pdf";
    indexed_mtime_ms: number;
    indexed_revision: number;
  }> = [];
  if (ctx.ftsIndex) {
    try {
      // v2.0.0-beta.2 P0 fix: filter excluded paths from FTS5 hits BEFORE
      // chunk-collapse + RRF. The .fts5.db can contain entries from when the
      // index was built without exclusion flags (or with different flags).
      // Pre-fix, BM25 search returned excluded chunks via the hybrid pipeline.
      const rawFtsHits = ctx.ftsIndex.searchWithReceipts(args.query, { limit: fanOutK, folder: args.folder });
      const ftsHits = await filterLiveVaultHits(
        vault,
        rawFtsHits.filter((h) => !vault.isExcluded(h.rel_path)),
        (hit) => hit.rel_path,
        fanOutK,
        (hit) => hit,
        (receipts) => ctx.ftsIndex?.currentSourceReceiptMask(receipts) ?? receipts.map(() => false)
      );
      // v2.2.0: granularity branch.
      //   "note"  → collapse multi-chunk hits per note (best-rank wins),
      //             RRF fuses on path key.
      //   "block" → keep each chunk distinct, RRF fuses on `path#chunk_index`.
      if (granularity === "block") {
        bm25Ranked = ftsHits.map((h, i) => ({
          id: `${h.rel_path}#${h.chunk_index}`,
          rank: i + 1,
          score: h.score,
          snippet: h.snippet,
          chunk_index: h.chunk_index,
          line_start: h.line_start,
          line_end: h.line_end,
          kind: h.kind,
          indexed_mtime_ms: h.indexed_mtime_ms,
          indexed_revision: h.indexed_revision
        }));
      } else {
        const bestPerNote = new Map<
          string,
          {
            score: number;
            rank: number;
            snippet: string;
            chunk_index: number;
            line_start: number;
            line_end: number;
            kind: "md" | "pdf";
            indexed_mtime_ms: number;
            indexed_revision: number;
          }
        >();
        ftsHits.forEach((h, i) => {
          const existing = bestPerNote.get(h.rel_path);
          if (!existing || i < existing.rank) {
            bestPerNote.set(h.rel_path, {
              score: h.score,
              rank: i + 1,
              snippet: h.snippet,
              chunk_index: h.chunk_index,
              line_start: h.line_start,
              line_end: h.line_end,
              kind: h.kind,
              indexed_mtime_ms: h.indexed_mtime_ms,
              indexed_revision: h.indexed_revision
            });
          }
        });
        bm25Ranked = Array.from(bestPerNote.entries()).map(([id, b]) => ({
          id,
          rank: b.rank,
          score: b.score,
          snippet: b.snippet,
          chunk_index: b.chunk_index,
          line_start: b.line_start,
          line_end: b.line_end,
          kind: b.kind,
          indexed_mtime_ms: b.indexed_mtime_ms,
          indexed_revision: b.indexed_revision
        }));
        // Re-sort to ensure 1-based ranks are consecutive after dedup.
        bm25Ranked.sort((a, b) => a.rank - b.rank);
        for (let i = 0; i < bm25Ranked.length; i++) {
          const hit = bm25Ranked[i];
          if (hit) hit.rank = i + 1;
        }
      }
      if (bm25Ranked.length > 0) signalsUsed.push("bm25");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      signalErrors.bm25 = msg;
      process.stderr.write(`obsidian_search: BM25 ranker failed — ${msg}\n`);
    }
  }

  // ─── TF-IDF ─────────────────────────────────────────────────────────────
  // Always available (in-memory, no native deps).
  let tfidfRanked: Array<{ id: string; rank: number; score: number; snippet: string }> = [];
  try {
    const tfidf = await semanticSearch(vault, {
      query: args.query,
      folder: args.folder,
      limit: fanOutK,
      min_score: recall === "relaxed" ? HYBRID_TFIDF_RECALL_FLOOR : HYBRID_TFIDF_FLOOR
    });
    tfidfRanked = tfidf.matches.map((m, i) => ({
      id: m.path,
      rank: i + 1,
      score: m.score,
      snippet: m.snippet
    }));
    if (tfidfRanked.length > 0) signalsUsed.push("tfidf");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    signalErrors.tfidf = msg;
    process.stderr.write(`obsidian_search: TF-IDF ranker failed — ${msg}\n`);
  }

  // ─── ML embeddings (if .embed.db exists) ────────────────────────────────
  let embedRanked: Array<{
    id: string;
    rank: number;
    score: number;
    snippet: string;
    chunk_index?: number;
    line_start?: number;
    line_end?: number;
    /** v2.8.0: content-source kind ("md" | "pdf"). */
    kind: "md" | "pdf";
    indexed_mtime_ms: number;
    indexed_revision: number;
  }> = [];
  if (watcherSemanticRouteIsQuarantined(ctx.watcherHealth)) {
    signalErrors.embeddings = SEMANTIC_ROUTE_QUARANTINED;
  } else if (ctx.embedFile !== null && existsSync(ctx.embedFile)) {
    try {
      // v2.0.0-beta.1 P1 fix: pass `min_score: 0` to fan-out the embeddings
      // ranker uniformly with BM25 (no floor) and TF-IDF (0.05 floor). The
      // user-facing precision filter happens AFTER fusion via `min_signals`,
      // not before — pre-fix, embeddings used the standalone tool's 0.3
      // default which silently shrank the embedding-side candidate pool and
      // starved RRF of cross-signal evidence.
      const embed = await embeddingsSearch(
        vault,
        { query: args.query, folder: args.folder, limit: fanOutK, model: args.embedding_model, min_score: 0 },
        ctx.embedFile,
        ctx.hnsw,
        ctx.watcherHealth
      );
      // v2.2.0: granularity branch — same shape as BM25 above.
      if (granularity === "block") {
        embedRanked = embed.matches.map((m, i) => {
          const id = `${m.path}#${m.chunk_index ?? 0}`;
          const receipt = embedHitReceipts.get(m);
          if (receipt === undefined) {
            throw new Error("Embedding hit lost its internal source-generation receipt");
          }
          return {
            id,
            rank: i + 1,
            score: m.score,
            snippet: m.snippet,
            chunk_index: m.chunk_index,
            line_start: m.line_start,
            line_end: m.line_end,
            kind: m.kind,
            indexed_mtime_ms: receipt.indexed_mtime_ms,
            indexed_revision: receipt.indexed_revision
          };
        });
      } else {
        const bestPerNote = new Map<
          string,
          {
            score: number;
            rank: number;
            snippet: string;
            chunk_index: number;
            line_start: number;
            line_end: number;
            kind: "md" | "pdf";
            indexed_mtime_ms: number;
            indexed_revision: number;
          }
        >();
        embed.matches.forEach((m, i) => {
          const receipt = embedHitReceipts.get(m);
          if (receipt === undefined) {
            throw new Error("Embedding hit lost its internal source-generation receipt");
          }
          const existing = bestPerNote.get(m.path);
          if (!existing || i < existing.rank) {
            bestPerNote.set(m.path, {
              score: m.score,
              rank: i + 1,
              snippet: m.snippet,
              chunk_index: m.chunk_index,
              line_start: m.line_start,
              line_end: m.line_end,
              kind: m.kind,
              indexed_mtime_ms: receipt.indexed_mtime_ms,
              indexed_revision: receipt.indexed_revision
            });
          }
        });
        embedRanked = Array.from(bestPerNote.entries()).map(([id, b]) => ({
          id,
          rank: b.rank,
          score: b.score,
          snippet: b.snippet,
          chunk_index: b.chunk_index,
          line_start: b.line_start,
          line_end: b.line_end,
          kind: b.kind,
          indexed_mtime_ms: b.indexed_mtime_ms,
          indexed_revision: b.indexed_revision
        }));
        embedRanked.sort((a, b) => a.rank - b.rank);
        for (let i = 0; i < embedRanked.length; i++) {
          const hit = embedRanked[i];
          if (hit) hit.rank = i + 1;
        }
      }
      if (embedRanked.length > 0) signalsUsed.push("embeddings");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      signalErrors.embeddings = msg;
      process.stderr.write(`obsidian_search: embeddings ranker failed — ${msg}\n`);
    }
  } else if (ctx.embedFile !== null) {
    try {
      await assertEmbeddingIndexNotQuarantined(ctx.embedFile, vault.root);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      signalErrors.embeddings = msg;
      process.stderr.write(`obsidian_search: embeddings ranker failed — ${msg}\n`);
    }
  }

  // B3 — TF-IDF is note-scoped. At block granularity BM25 and embeddings
  // fuse on `path#chunk`. Project each TF-IDF note onto the block ids those
  // rankers already produced for that path; if none exist, emit `path#0`
  // (the same fallback embeddings uses for a missing chunk_index).
  if (granularity === "block" && tfidfRanked.length > 0) {
    const blockIdsByPath = new Map<string, string[]>();
    const recordBlockId = (id: string): void => {
      const notePath = stripChunkSuffix(id);
      const existing = blockIdsByPath.get(notePath);
      if (existing) {
        if (!existing.includes(id)) existing.push(id);
      } else {
        blockIdsByPath.set(notePath, [id]);
      }
    };
    for (const h of bm25Ranked) recordBlockId(h.id);
    for (const h of embedRanked) recordBlockId(h.id);
    const projected: typeof tfidfRanked = [];
    for (const hit of tfidfRanked) {
      const targets = blockIdsByPath.get(hit.id);
      if (targets === undefined || targets.length === 0) {
        projected.push({ ...hit, id: `${hit.id}#0` });
        continue;
      }
      for (const id of targets) projected.push({ ...hit, id });
    }
    tfidfRanked = projected;
  }

  // ─── RRF fusion ─────────────────────────────────────────────────────────
  let fused = reciprocalRankFusion(
    {
      bm25: bm25Ranked.map((h) => ({ id: h.id, rank: h.rank, score: h.score })),
      tfidf: tfidfRanked.map((h) => ({ id: h.id, rank: h.rank, score: h.score })),
      embeddings: embedRanked.map((h) => ({ id: h.id, rank: h.rank, score: h.score }))
    },
    { topK: Math.max(limit * 4, 30) } // overshoot — supply the candidate-set in-degree tie-break
  );

  // v3.10.0-rc.8 (post-rc.7 audit) — privacy guard at the SOURCE, for parity
  // with the rc.18 L-HYB-1 response-build guard. The fusion-stage consumers of
  // `fused` run BEFORE that terminal guard: graph-boost (below) calls
  // `vault.readNote` to parse a candidate's wikilinks — reading its CONTENT —
  // and the rc.5 recency re-rank stats a candidate's mtime. Each ranker arm
  // ALREADY drops excluded paths (BM25 + embeddings post-filter, TF-IDF via
  // listMarkdown) AND the response-build guard (~line 1790) drops them from
  // output — so this is a THIRD, defense-in-depth layer that still holds if a
  // future ranker arm forgets its per-arm filter (L-HYB-1's rationale: "RRF
  // fusion trusts ranker inputs; don't"). Pruning here makes every downstream
  // fusion stage excluded-free by construction. Extracted to the pure
  // {@link pruneExcludedHits} and unit-tested directly: the public searchHybrid
  // path can't inject an excluded id into `fused` (the per-arm filters already
  // prevent it), so an integration test of this layer would be vacuous.
  fused = pruneExcludedHits(fused, (p) => vault.isExcluded(p), granularity);
  fused = await filterLiveVaultHits(vault, fused, (hit) => vaultPathOfHit(hit.id, granularity), fused.length);

  // S-5 — snapshot the pure-RRF order/score BEFORE any re-rank stage runs.
  if (exRrf) {
    fused.forEach((f, i) => {
      exRrf.set(f.id, { rank: i, score: round5(f.score) });
    });
  }

  // ─── v2.3.0: Wikilink graph-boost ───────────────────────────────────────
  // Break equal RRF-score ties by counting how many *other* fused candidates
  // link to each one. This is a bounded candidate-set in-degree signal, not
  // an iterative graph rank: there is no damping, propagation, or score addend.
  // in_degree is a sort key after RRF: it breaks equal
  // RRF totals and cannot override a stronger ranker signal. Requires no new
  // index — uses already-cached parsed wikilinks per note.
  // This requires an Obsidian-aware layer over the retrieval engine:
  // wikilinks are the domain primitive used for the bounded post-fusion
  // signal. No cross-project uniqueness is assumed here.
  const graphBoost = args.graph_boost !== false; // default ON
  if (graphBoost && fused.length > 1) {
    // v3.7.16 P2-16 — strip the `#chunk-N` suffix ONLY when it's a chunk
    // marker, not a literal `#` in the filename. Pre-3.7.16 `f.id.split("#")[0]`
    // mangled `C# Notes.md` → `C` and broke graph boost for any filename
    // containing `#`. The shared helper strips `#<digits>` ONLY at the
    // end of the id, matching the chunker's `${path}#${chunkIndex}` format.
    const candidatePaths = new Set<string>();
    for (const f of fused) {
      const candidatePath = stripChunkSuffix(f.id);
      // v3.7.12 M6 — skip non-markdown candidates. PDF/canvas/base files
      // can show up in `fused` (PDFs ride the same FTS5 + embeddings tables
      // when --include-pdfs is on) but they don't have wikilinks parsable
      // by `vault.readNote`. Calling `readNote` on `Foo.pdf` triggers an
      // I/O round-trip + UTF-8 decode of binary bytes + a swallowed parse
      // error — wasted work that the try/catch was hiding. Restrict to
      // `.md` so graph boost stays a wikilinks-on-markdown signal.
      const lower = candidatePath.toLowerCase();
      if (!lower.endsWith(".md")) continue;
      candidatePaths.add(candidatePath);
    }
    const outLinks = new Map<string, Set<string>>();
    for (const candidatePath of candidatePaths) {
      try {
        const note = await vault.readNote(vault.resolveInside(candidatePath));
        const targets = new Set<string>();
        for (const wl of note.parsed.wikilinks) {
          if (!wl.target) continue;
          // Wikilinks can be by basename ("Foo") or relative path ("Sub/Foo").
          // Normalize both forms so the membership test catches either.
          // v3.10.0-rc.66 (round-3 audit) — fold through foldName (NFC + case-fold), the same
          // canonical key the other 14 rc.46 name-comparison sites + findBestMatch use. Without
          // it, a wikilink target (NFC, user-authored) never matched a candidate path (NFD, as a
          // filesystem can return it), so an accented note silently lost its graph-boost in-degree tie-break.
          // This was the one name-comparison site the rc.46 sweep missed (it used `stripMd`
          // WITHOUT `.toLowerCase()`, so the name-fold detector's signature didn't catch it).
          targets.add(foldName(wl.target));
          targets.add(foldName(stripMd(wl.target)));
        }
        outLinks.set(candidatePath, targets);
      } catch {
        // skip unreadable notes
      }
    }
    const inDegreeById = new Map<string, number>();
    for (const f of fused) {
      const fPath = stripChunkSuffix(f.id); // v3.7.16 P2-16
      const fBasename = stripMd(path.basename(fPath));
      let inDegree = 0;
      for (const [otherPath, targets] of outLinks) {
        if (otherPath === fPath) continue;
        // rc.66 — fold the candidate keys through the SAME canonical key as the targets above.
        if (targets.has(foldName(fPath)) || targets.has(foldName(stripMd(fPath))) || targets.has(foldName(fBasename))) {
          inDegree += 1;
        }
      }
      if (inDegree > 0) {
        inDegreeById.set(f.id, inDegree);
        if (exGraph) exGraph.set(f.id, { in_degree: inDegree, score_delta: 0 });
      }
    }
    fused.sort((a, b) => {
      const scoreCmp = b.score - a.score;
      if (scoreCmp !== 0) return scoreCmp;
      return (inDegreeById.get(b.id) ?? 0) - (inDegreeById.get(a.id) ?? 0);
    });
  }

  // Build snippet/chunk lookup tables for attaching the best evidence per
  // note in the final response.
  const bm25Map = new Map(bm25Ranked.map((h) => [h.id, h]));
  const tfidfMap = new Map(tfidfRanked.map((h) => [h.id, h]));
  const embedMap = new Map(embedRanked.map((h) => [h.id, h]));

  // ─── v2.9.0: Cross-encoder reranking (post-RRF, post-graph-boost) ────────
  // Take the top-N fused candidates, score each (query, snippet) pair with a
  // BGE-style cross-encoder, and re-sort. Cross-encoder is far more accurate
  // than bi-encoder cosine for relevance ranking — it sees query+document
  // interaction directly. ~30-50ms per query overhead on M1 CPU at N=50.
  //
  // Failures are caught and surfaced as `signal_errors.reranker` so a model
  // load problem doesn't poison the whole search response. The fused order
  // (RRF + graph-boost) is preserved if reranking fails.
  let rerankerScores: Map<string, number> | null = null;
  let rerankedPairs = 0;
  if ((ctx.reranker || ctx.rerankerOverride) && fused.length > 0) {
    const topN = ctx.reranker?.topN ?? 50;
    const rerankBatch = fused.slice(0, topN);
    try {
      // Prefer the test-injected reranker when present; otherwise lazy-load.
      let reranker: { score(query: string, passages: readonly string[]): Promise<number[]> };
      if (ctx.rerankerOverride) {
        reranker = ctx.rerankerOverride;
      } else {
        // v3.10.0-rc.13 (bug-report Issue 9) — reranker lifecycle logging.
        // Runtime paths load only from the local cache; a miss fails closed and
        // preserves the RRF order. Announce the potentially slow ONNX session
        // load before it blocks and confirm after — three distinguishable states
        // (loading… / loaded / failed) on stderr.
        const emb = await import("../embeddings.js");
        const rmodel = emb.resolveRerankerModel(ctx.reranker?.alias);
        process.stderr.write(
          `obsidian_search: reranker '${rmodel.alias}' loading from local cache (~${rmodel.approxSizeMB} MB; pre-cache with 'enquire-mcp install-model ${rmodel.alias}')…\n`
        );
        reranker = await emb.loadReranker(ctx.reranker?.alias);
      }
      // For each candidate, find the best snippet (BM25 > embeddings > TF-IDF)
      // and pair it with the query. Empty-snippet candidates go to the bottom
      // by getting a -Infinity score (sort below scored candidates).
      //
      // v3.7.6 M-12 (external audit) — pre-fix the empty-snippet sentinel
      // was implicit: we passed `""` to the reranker and the comment
      // claimed those candidates would get -Infinity, but the reranker
      // returned a real (low) score for `""` and that score was used.
      // Now: track which passages were empty BEFORE scoring, and
      // explicitly set their final score to -Infinity regardless of
      // what the reranker returned. Matches the comment's contract.
      const emptySnippetIds = new Set<string>();
      const passages = rerankBatch.map((f) => {
        const bm = bm25Map.get(f.id);
        const emb = embedMap.get(f.id);
        const tf = tfidfMap.get(f.id);
        const snippet = bm?.snippet ?? emb?.snippet ?? tf?.snippet ?? "";
        if (!snippet.trim()) emptySnippetIds.add(f.id);
        // Strip FTS5 «…» highlight markers — they're cosmetic and the
        // reranker should see clean prose. Limit to ~600 chars to stay
        // safely under the model's 512-token budget (rough char/token ratio
        // varies by language; 600 chars ≈ 200 tokens for English / Cyrillic
        // per the multilingual model's tokenizer, well under 512).
        return snippet.replace(/[«»]/g, "").slice(0, 600);
      });
      const scores = await reranker.score(args.query, passages);
      if (!Array.isArray(scores) || scores.length !== rerankBatch.length) {
        throw new TypeError(
          `reranker returned ${Array.isArray(scores) ? scores.length : "a non-array result"} scores for ${rerankBatch.length} passages`
        );
      }
      for (const score of scores) {
        if (typeof score !== "number" || !Number.isFinite(score)) {
          throw new TypeError("reranker returned a non-finite score");
        }
      }
      const admittedScores = new Map<string, number>();
      for (let i = 0; i < rerankBatch.length; i++) {
        const f = rerankBatch[i];
        const s = scores[i];
        if (!f || s === undefined) throw new Error("reranker score admission lost batch alignment");
        // v3.7.6 M-12 — pin empty-snippet candidates to -Infinity per
        // the documented contract. Otherwise honor the reranker score.
        if (emptySnippetIds.has(f.id)) {
          admittedScores.set(f.id, Number.NEGATIVE_INFINITY);
        } else {
          admittedScores.set(f.id, s);
        }
      }
      // Sort the top-N by reranker score; everything below top-N keeps RRF
      // order. We do this by re-ordering fused[0..topN] in place.
      const reordered = [...rerankBatch].sort((a, b) => {
        const sa = admittedScores.get(a.id) ?? -Infinity;
        const sb = admittedScores.get(b.id) ?? -Infinity;
        return sb - sa;
      });
      const posBeforeRerank = exRerank ? posOf(fused) : undefined;
      for (let i = 0; i < reordered.length; i++) {
        fused[i] = reordered[i] as (typeof fused)[number];
      }
      rerankerScores = admittedScores;
      if (exRerank && posBeforeRerank) {
        const posAfter = posOf(fused);
        for (const [id, sc] of admittedScores) {
          if (!Number.isFinite(sc)) continue; // empty-snippet -Infinity sentinels omitted
          exRerank.set(id, {
            score: round5(sc),
            rank_before: posBeforeRerank.get(id) ?? -1,
            rank_after: posAfter.get(id) ?? -1
          });
        }
      }
      rerankedPairs = rerankBatch.length;
      if (!ctx.rerankerOverride) {
        process.stderr.write(`obsidian_search: reranker loaded; reranked ${rerankedPairs} pairs\n`);
      }
    } catch (err) {
      rerankerScores = null;
      rerankedPairs = 0;
      const msg = err instanceof Error ? err.message : String(err);
      // Add to signalErrors so it surfaces in the response. Reranker is not
      // a "signal" per se but the existing dict is the right home.
      (signalErrors as Record<string, string>).reranker = msg;
      process.stderr.write(`obsidian_search: reranker failed — ${msg}\n`);
    }
  }

  // ─── v3.10 (rc.5): opt-in recency re-ranking ────────────────────────────
  // OFF unless `--recency-weight > 0`. Blends each candidate's RELEVANCE RANK
  // (its current position in `fused`, after RRF + graph-boost + reranker) with
  // a recency score derived from the note's LIVE on-disk mtime:
  //   key = (1 - w) * 1/(1+pos) + w * recencyScore(ageDays, staleDays)
  // The relevance term is rank-based (scale-free), so the blend is agnostic to
  // whether the order came from RRF or the cross-encoder — sidestepping the
  // score-magnitude mismatch between those stages. `w = 0` makes `key` a
  // strictly-decreasing function of `pos` ⇒ the order is preserved exactly
  // (provable no-op — which is why the default ranking stays relevance-pure).
  // Bounded: stats ≤ `fused.length` (≤ topK) unique paths, ONLY when enabled.
  // Fail-soft throughout — any stat / import failure keeps the relevance order.
  if (ctx.recency && ctx.recency.weight > 0 && fused.length > 1) {
    try {
      const { stat } = await import("node:fs/promises");
      const w = Math.min(1, Math.max(0, ctx.recency.weight));
      const staleDays = ctx.recency.staleDays;
      const now =
        typeof ctx.recency.nowMs === "number" && Number.isFinite(ctx.recency.nowMs) ? ctx.recency.nowMs : Date.now();
      const pathOf = (id: string): string => vaultPathOfHit(id, granularity);
      const uniquePaths = [...new Set(fused.map((f) => pathOf(f.id)))];
      const ageByPath = new Map<string, number>();
      await Promise.all(
        uniquePaths.map(async (p) => {
          try {
            const s = await stat(vault.resolveInside(p));
            ageByPath.set(p, computeStaleness(s.mtimeMs, now, staleDays).age_days);
          } catch {
            // unstattable (e.g. deleted mid-flight) — omit; recency score 0 below.
          }
        })
      );
      const exAgeRec = exRecency ? new Map<string, { age: number; rec: number; statted: boolean }>() : undefined;
      const blended = fused.map((f, pos) => {
        const age = ageByPath.get(pathOf(f.id));
        const rec = typeof age === "number" ? recencyScore(age, staleDays) : 0;
        if (exAgeRec)
          exAgeRec.set(f.id, { age: typeof age === "number" ? age : 0, rec, statted: typeof age === "number" });
        const relevance = 1 / (1 + pos);
        return { f, key: (1 - w) * relevance + w * rec };
      });
      const posBeforeRecency = exRecency ? posOf(fused) : undefined;
      blended.sort((a, b) => b.key - a.key);
      for (let i = 0; i < blended.length; i++) {
        const b = blended[i];
        if (b) fused[i] = b.f;
      }
      if (exRecency && exAgeRec && posBeforeRecency) {
        const posAfter = posOf(fused);
        for (const f of fused) {
          const ar = exAgeRec.get(f.id);
          if (!ar) continue;
          // rc.12 — omit the entry for an unstattable path (deleted mid-flight):
          // it contributed recency 0, but reporting `age_days: 0` alongside
          // `recency_score: 0` would be internally inconsistent (age 0 ⇒ score 1).
          if (!ar.statted) continue;
          exRecency.set(f.id, {
            age_days: ar.age,
            recency_score: round5(ar.rec),
            rank_before: posBeforeRecency.get(f.id) ?? -1,
            rank_after: posAfter.get(f.id) ?? -1
          });
        }
      }
    } catch {
      // node:fs/promises import failed (should never happen) — keep relevance order.
    }
  }

  // ─── v3.11.0: opt-in closed-loop feedback re-ranking ────────────────────────
  // OFF unless `--feedback-weight > 0` AND at least one note has feedback. Blends
  // each candidate's RELEVANCE RANK (current `pos` in `fused`, after RRF +
  // graph-boost + reranker + any recency re-rank above) with its feedback score:
  //   key = (1 - w) * 1/(1+pos) + w * feedbackScore(path)
  // Same scale-free rank-based relevance term as the recency block, so the blend
  // is order-source-agnostic. `w = 0` (or no scores) ⇒ `key` strictly decreasing
  // in `pos` ⇒ order preserved exactly (provable no-op). Pure + in-memory (no
  // disk I/O) — the score map is computed once per call from the FeedbackStore.
  // Applied AFTER recency so the explicit human "this helped" signal wins ties.
  if (ctx.feedback && ctx.feedback.weight > 0 && ctx.feedback.scores.size > 0 && fused.length > 1) {
    const w = Math.min(1, Math.max(0, ctx.feedback.weight));
    const fbScores = ctx.feedback.scores;
    const fbPathOf = (id: string): string => vaultPathOfHit(id, granularity);
    const exFbTmp = exFeedback ? new Map<string, number>() : undefined;
    const blended = fused.map((f, pos) => {
      const fb = fbScores.get(fbPathOf(f.id)) ?? 0;
      if (exFbTmp) exFbTmp.set(f.id, fb);
      const relevance = 1 / (1 + pos);
      return { f, key: (1 - w) * relevance + w * fb };
    });
    const posBeforeFb = exFeedback ? posOf(fused) : undefined;
    blended.sort((a, b) => b.key - a.key);
    for (let i = 0; i < blended.length; i++) {
      const b = blended[i];
      if (b) fused[i] = b.f;
    }
    if (exFeedback && exFbTmp && posBeforeFb) {
      const posAfter = posOf(fused);
      for (const f of fused) {
        const fb = exFbTmp.get(f.id);
        if (fb === undefined) continue;
        exFeedback.set(f.id, {
          feedback_score: round5(fb),
          rank_before: posBeforeFb.get(f.id) ?? -1,
          rank_after: posAfter.get(f.id) ?? -1
        });
      }
    }
  }

  const matches: SearchHybridHit[] = [];
  for (const f of fused) {
    const numSignals = Object.keys(f.per_signal).length;
    if (numSignals < minSignals) continue;
    // v3.8.0-rc.18 L-HYB-1 (Cursor external audit on rc.15) — terminal
    // defense-in-depth privacy filter. Per-ranker arms (BM25 ~1262,
    // embeddings ~1019, TF-IDF via listMarkdown) already exclude private
    // paths, but RRF fusion trusts ranker inputs. If a future ranker arm
    // ships without the per-arm filter, this terminal guard prevents leakage
    // into the final SearchHybridHit[]. Cheap (string-glob match) and closes
    // the ε-class sibling gap noted by the audit.
    const pathForFilter = vaultPathOfHit(f.id, granularity);
    if (vault.isExcluded(pathForFilter)) continue;
    try {
      const live = await vault.stat(pathForFilter);
      if (!live.isFile) continue;
      // A candidate may spend time in TF-IDF, graph, reranker, recency, or
      // feedback awaits after its persisted ranker arm was first admitted.
      // Re-check every persisted evidence receipt immediately before choosing
      // a stored snippet for the response. Conservatively drop the whole fused
      // candidate if either contributing persisted generation is no longer
      // current; the next call can retrieve the new live generation.
      const bm25Receipt = bm25Map.get(f.id);
      const embedReceipt = embedMap.get(f.id);
      if (bm25Receipt !== undefined && live.mtimeMs !== bm25Receipt.indexed_mtime_ms) continue;
      if (embedReceipt !== undefined && live.mtimeMs !== embedReceipt.indexed_mtime_ms) continue;
    } catch {
      continue;
    }
    // v3.10 (rc.10) — opt-in frontmatter filter. Runs ONLY when the caller
    // passed `filter_frontmatter` (else skipped — byte-identical default).
    // PDFs/canvas have no YAML frontmatter, so a frontmatter filter excludes
    // them without a binary-decoding read. Otherwise read the note (cached;
    // graph-boost has usually warmed it) and keep only if its frontmatter
    // satisfies the filter. The candidate pool is already excluded-pruned
    // (rc.8), so no excluded note's frontmatter is ever read here. Fail-soft:
    // an unreadable candidate can't be verified → excluded (honors the filter).
    if (fmFilter) {
      if (!pathForFilter.toLowerCase().endsWith(".md")) continue;
      let fm: Record<string, unknown> | undefined;
      try {
        const note = await vault.readNote(vault.resolveInside(pathForFilter));
        fm = note.parsed.frontmatter;
      } catch {
        continue;
      }
      if (!frontmatterMatches(fm, fmFilter)) continue;
    }
    // Snippet preference: BM25 > embeddings > TF-IDF (BM25 snippets bracket
    // the matched terms with «…», highest signal-to-noise).
    const bm = bm25Map.get(f.id);
    const emb = embedMap.get(f.id);
    const tf = tfidfMap.get(f.id);
    const bestEvidence = bm ?? emb ?? tf;
    // Build per_signal as a Partial — only include keys that actually
    // contributed. Setting `key: undefined` keeps the key visible in
    // Object.keys() and JSON.stringify, which leaks "this signal exists
    // but didn't match" instead of "this signal wasn't even running".
    const perSignal: SearchHybridHit["per_signal"] = {};
    if (f.per_signal.bm25) perSignal.bm25 = { rank: f.per_signal.bm25.rank, score: f.per_signal.bm25.score };
    if (f.per_signal.tfidf) perSignal.tfidf = { rank: f.per_signal.tfidf.rank, score: f.per_signal.tfidf.score };
    if (f.per_signal.embeddings) {
      perSignal.embeddings = { rank: f.per_signal.embeddings.rank, score: f.per_signal.embeddings.score };
    }
    // v2.2.0: when granularity is "block", f.id is "path#chunk_index" — split
    // back into path + chunk_index for the response. When "note", f.id is
    // just the path. Use the numeric-suffix helper so `C# Notes.md#3` keeps
    // the filename hash.
    let pathPart = f.id;
    let chunkFromId: number | undefined;
    if (granularity === "block") {
      const split = splitChunkSuffix(f.id);
      pathPart = split.path;
      chunkFromId = split.chunk;
    }
    // v2.8.0: derive content-source kind. BM25 / embeddings hits carry it
    // explicitly; TF-IDF doesn't (it only runs over markdown). Either
    // ranker reporting "pdf" wins; otherwise fall back to "md".
    const kind: "md" | "pdf" = bm?.kind === "pdf" || emb?.kind === "pdf" ? "pdf" : "md";
    // For PDFs, the title is best derived from the filename without
    // `.md`-stripping (PDFs don't have that extension); use the .pdf-stripped
    // form so titles read naturally in agent output.
    const baseName = path.basename(pathPart);
    const title = kind === "pdf" ? baseName.replace(/\.pdf$/i, "") : stripMd(baseName);
    const rerankerScore = rerankerScores?.get(f.id);
    const chunkIndex = chunkFromId ?? bm?.chunk_index ?? emb?.chunk_index;
    const lineStart = bm?.line_start ?? emb?.line_start;
    const lineEnd = bm?.line_end ?? emb?.line_end;
    const hit: SearchHybridHit = {
      path: pathPart,
      title,
      score: Math.round(f.score * 100000) / 100000,
      snippet: bestEvidence?.snippet ?? "",
      ...(chunkIndex !== undefined ? { chunk_index: chunkIndex } : {}),
      ...(lineStart !== undefined ? { line_start: lineStart } : {}),
      ...(lineEnd !== undefined ? { line_end: lineEnd } : {}),
      kind,
      per_signal: perSignal,
      ...(typeof rerankerScore === "number" && Number.isFinite(rerankerScore)
        ? { reranker_score: Math.round(rerankerScore * 100000) / 100000 }
        : {})
    };
    const generationReceipts: HybridHitGenerationReceipts = {
      ...(bm
        ? {
            bm25: {
              rel_path: pathPart,
              kind: bm.kind,
              indexed_mtime_ms: bm.indexed_mtime_ms,
              indexed_revision: bm.indexed_revision
            }
          }
        : {}),
      ...(emb
        ? {
            embeddings: {
              rel_path: pathPart,
              kind: emb.kind,
              indexed_mtime_ms: emb.indexed_mtime_ms,
              indexed_revision: emb.indexed_revision
            }
          }
        : {})
    };
    if (generationReceipts.bm25 !== undefined || generationReceipts.embeddings !== undefined) {
      hybridHitGenerationReceipts.set(hit, generationReceipts);
    }
    // S-5 — assemble the per-stage explanation from the accumulators. `final_rank`
    // is this hit's 0-based position in the returned matches (= current length).
    if (explain) {
      const ex: SearchHitExplain = {
        rrf: exRrf?.get(f.id) ?? { rank: -1, score: round5(f.score) },
        final_rank: matches.length
      };
      const g = exGraph?.get(f.id);
      if (g) ex.graph_boost = g;
      const r = exRerank?.get(f.id);
      if (r) ex.reranker = r;
      const rc = exRecency?.get(f.id);
      if (rc) ex.recency = rc;
      const fb = exFeedback?.get(f.id);
      if (fb) ex.feedback = fb;
      hit.explain = ex;
    }
    matches.push(hit);
    if (matches.length >= limit) break;
  }

  // v3.10 — forgetting-aware freshness enrichment. Attach age_days/stale to
  // each final hit by statting its CURRENT on-disk mtime (not the indexed
  // mtime in FTS5/embed-db source_state, which can lag a live edit). Bounded:
  // O(unique paths in matches) ≤ limit stats, run concurrently. Fail-soft —
  // any stat error (e.g. file deleted between fusion and now) just omits the
  // two fields for that hit; a staleness-enrichment failure must never break
  // search. Block granularity repeats a path across chunks, so dedupe first.
  try {
    const { stat } = await import("node:fs/promises");
    const now = Date.now();
    const uniquePaths = [...new Set(matches.map((m) => m.path))];
    const mtimeByPath = new Map<string, number>();
    await Promise.all(
      uniquePaths.map(async (p) => {
        try {
          const s = await stat(vault.resolveInside(p));
          mtimeByPath.set(p, s.mtimeMs);
        } catch {
          // file vanished or unreadable — leave it out of the map (fields omitted)
        }
      })
    );
    for (const m of matches) {
      const mtimeMs = mtimeByPath.get(m.path);
      if (typeof mtimeMs === "number") Object.assign(m, computeStaleness(mtimeMs, now));
    }
  } catch {
    // node:fs/promises import failed (should never happen) — skip enrichment.
  }

  // Last await before this public method returns: repeat current-generation
  // admission after every frontmatter/reranker/freshness await above.
  const embedReceiptReader = await openHybridEmbedReceiptReader(vault, ctx.embedFile, matches);
  let currentMatches: SearchHybridHit[];
  try {
    currentMatches = await filterCurrentHybridHits(vault, matches, ctx.ftsIndex, embedReceiptReader);
  } finally {
    embedReceiptReader?.close();
  }
  currentMatches.forEach((match, finalRank) => {
    if (match.explain) match.explain.final_rank = finalRank;
  });

  // v2.0.0-beta.2 P1 fix: surface signal_errors only when at least one
  // ranker actually failed. Omit the key when all signals ran cleanly so
  // happy-path responses stay narrow.
  const response: SearchHybridResponse = {
    query: args.query,
    method: "rrf",
    k: RRF_K,
    signals_used: signalsUsed,
    total_candidates: fused.length,
    matches: currentMatches
  };
  if (Object.keys(signalErrors).length > 0) {
    response.signal_errors = signalErrors;
  }
  // v3.10.0-rc.13 (Issue 9) — surface the reranker outcome when one was
  // requested, so callers can distinguish "applied N pairs" from "silently fell
  // back to RRF" (and, on failure, why). `rerankerScores` is set iff the
  // cross-encoder ran successfully; otherwise carry the reason.
  if (ctx.reranker || ctx.rerankerOverride) {
    response.reranked = rerankerScores
      ? { applied: true, pairs: rerankedPairs }
      : {
          applied: false,
          reason: (signalErrors as { reranker?: string }).reranker ?? "no candidates to rerank"
        };
  }
  if (recall === "relaxed") response.recall_fallback = { applied: true, tfidf_min_score: HYBRID_TFIDF_RECALL_FLOOR };
  return response;
}

/** Max EXTRA phrasings a single `obsidian_search` call may fan out over (rc.7).
 *  The tool handler prepends the main `query`, so the worst case is
 *  MAX_FANOUT_QUERIES + 1 = 9 full hybrid pipeline runs per call. */
export const MAX_FANOUT_QUERIES = 8;

/** v3.11.6-rc.15 (audit H-1) — how many fan-out sub-queries run concurrently.
 *  Bounds the simultaneous full pipelines (graph-boost / optional reranker /
 *  embedding) so a legal 9-phrasing request can't start 9 heavy pipelines at
 *  once on the event loop. Combined with the `buildTfidfIndex` single-flight
 *  (which collapses the shared corpus BUILD — the expensive read+tokenize scan,
 *  the H-1 amplifier — to ONE regardless), this bounds the worst-case cold
 *  fan-out cost. Same-scope calls that overlap also share discovery/cache
 *  validation; each query still performs its own terminal generation admission
 *  because its candidate/snippet work can finish at a different time. */
export const MAX_FANOUT_CONCURRENCY = 4;

/** Run `fn` over `items` with at most `limit` in flight at once, preserving
 *  input order in the result. A bounded-pool replacement for `Promise.all` on
 *  the fan-out path (rc.15). */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    // `const i = next++` is atomic (no await between read + increment), so no
    // two workers claim the same index.
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i] as T, i);
    }
  };
  const n = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

type SearchHybridArgs = Parameters<typeof searchHybrid>[1];
type SearchHybridCtx = Parameters<typeof searchHybrid>[2];

/**
 * v3.11.6-rc.7 (competitive-study C-4) — MULTI-QUERY FAN-OUT. Runs
 * {@link searchHybrid} once per phrasing and RRF-merges the result LISTS by
 * note path, so a note that ranks well for ANY phrasing floats to the top.
 * Useful when the note may use different vocabulary than the caller's first
 * phrasing (complements HyDE, which reshapes ONE query into an answer vector;
 * this fuses N independent phrasings). RRF fuses RANKS, not scores, so the
 * per-query reranker scores — explicitly "not comparable across queries" — are
 * combined safely by position.
 *
 * Each sub-query runs the full hybrid pipeline (BM25 + TF-IDF + embeddings +
 * optional rerank/recency/feedback); cost scales linearly with the phrasing
 * count, which is why the caller-facing schema caps it at {@link MAX_FANOUT_QUERIES}
 * (the tool handler prepends the main `query`, so the worst case is
 * MAX_FANOUT_QUERIES + 1 = 9 full pipeline runs).
 *
 * Granularity caveat (rc.12): the fan-out fuses BY NOTE PATH (`idOf: h.path`),
 * so `granularity: "block"` degrades to note-level in the fused result — one
 * hit per note, not per chunk (`chunk_index` reflects the best sub-hit and may
 * be absent). Use single-query mode when per-chunk hits matter.
 *
 * @param vault - Admitted vault used by every sub-query.
 * @param args - Base hybrid arguments plus bounded query phrasings.
 * @param ctx - Shared retrieval/persistence context.
 * @returns One note-level RRF-fused response.
 * @throws {TypeError} If a non-null `ctx.embedFile` is outside the exact `.embed.db` namespace.
 */
export async function searchHybridMulti(
  vault: Vault,
  args: SearchHybridArgs & { queries: string[] },
  ctx: SearchHybridCtx,
  recall: HybridRecallMode = "auto"
): Promise<SearchHybridResponse> {
  const strictResponse = await searchHybridMultiPass(vault, args, ctx, recall === "relaxed" ? "relaxed" : "strict");
  // Same rule as the single-query path, applied to the OUTER fused and admitted
  // response: every phrasing ran strict, so relaxing here cannot reorder a
  // search that already succeeded — it can only answer one that was empty.
  if (recall === "auto" && strictResponse.matches.length === 0 && strictResponse.signal_errors === undefined) {
    return searchHybridMultiPass(vault, args, ctx, "relaxed");
  }
  return strictResponse;
}

async function searchHybridMultiPass(
  vault: Vault,
  args: SearchHybridArgs & { queries: string[] },
  ctx: SearchHybridCtx,
  recall: "strict" | "relaxed"
): Promise<SearchHybridResponse> {
  if (ctx.embedFile !== null) assertEmbedDbFilePath(ctx.embedFile);
  const { reciprocalRankFusion, toRanked, RRF_K } = await import("../rrf.js");
  // S-5 — `explain` is a single-query diagnostic: each sub-query's per-stage
  // ranks refer to ITS own fusion, not this outer re-fusion, so a per-hit
  // explain here would be misleading. Drop it from the fan-out.
  const { queries, explain: _dropExplain, ...rest } = args;
  const limit = args.limit ?? 10;
  // Over-fetch per sub-query so the fused top-`limit` has a deep enough pool.
  const perQueryLimit = Math.min(100, Math.max(limit * 3, 30));

  // rc.15 (audit H-1) — bounded concurrency (was `Promise.all` = all 9 at once).
  // The shared TF-IDF corpus still builds ONCE via the buildTfidfIndex single-
  // flight; this additionally caps how many full pipelines run simultaneously.
  // Every phrasing runs at ONE floor, chosen here. A phrasing must never decide
  // for itself: relaxing one that came back empty would let it contribute ranks
  // to an outer fusion that already succeeded on the others, reordering a search
  // that was never empty. The fallback decision belongs after the outer fusion.
  const perQueryRecall: HybridRecallMode = recall === "relaxed" ? "relaxed" : "strict";
  const perQuery = await mapWithConcurrency(queries, MAX_FANOUT_CONCURRENCY, (q) =>
    searchHybrid(vault, { ...rest, query: q, limit: perQueryLimit }, ctx, perQueryRecall)
  );

  // Keep, per path, the best-scoring hit object across sub-queries for display
  // metadata (snippet / per_signal / kind); RRF decides the final order.
  const bestHit = new Map<string, SearchHybridHit>();
  const signals: Record<string, ReturnType<typeof toRanked>> = {};
  perQuery.forEach((res, i) => {
    signals[`q${i}`] = toRanked(res.matches, { idOf: (h) => h.path, scoreOf: (h) => h.score });
    for (const h of res.matches) {
      const cur = bestHit.get(h.path);
      if (!cur || h.score > cur.score) bestHit.set(h.path, h);
    }
  });

  const fused = reciprocalRankFusion(signals, { topK: limit });
  const matches: SearchHybridHit[] = fused
    .map((f) => {
      const h = bestHit.get(f.id);
      // rc.12 — round to 5dp, parity with the single-query path (which rounds
      // at response build); pre-rc.12 the multi path emitted raw RRF floats.
      if (!h) return null;
      const cloned = { ...h, score: Math.round(f.score * 100000) / 100000 };
      const receipts = hybridHitGenerationReceipts.get(h);
      if (receipts) hybridHitGenerationReceipts.set(cloned, receipts);
      return cloned;
    })
    .filter((h): h is SearchHybridHit => h !== null);

  // Union the per-query signal usage + errors so the response stays honest.
  const signalsUsed = new Set<"bm25" | "tfidf" | "embeddings">();
  const signalErrors: NonNullable<SearchHybridResponse["signal_errors"]> = {};
  for (const res of perQuery) {
    for (const s of res.signals_used) signalsUsed.add(s);
    if (res.signal_errors) Object.assign(signalErrors, res.signal_errors);
  }

  // rc.12 (re-sweep) — carry the v3.10.0-rc.13 Issue-9 reranker observability
  // through the fan-out. Pre-rc.12 the multi response silently DROPPED the
  // `reranked` field even though every sub-query ran the reranker, so a
  // reranker-enabled `queries[]` caller couldn't distinguish "reranked" from
  // "silently fell back" — the exact gap rc.13 closed for the single path.
  // Union semantics: applied iff EVERY sub-query applied (pairs summed);
  // otherwise not-applied with the first sub-query's reason.
  const subReranked = perQuery.map((r) => r.reranked).filter((r): r is NonNullable<typeof r> => r !== undefined);
  let reranked: SearchHybridResponse["reranked"];
  if (subReranked.length > 0) {
    const failed = subReranked.find((r) => !r.applied);
    reranked = failed
      ? { applied: false, reason: failed.reason ?? "a sub-query fell back to RRF" }
      : { applied: true, pairs: subReranked.reduce((n, r) => n + (r.pairs ?? 0), 0) };
  }

  // Sub-query hits can age while later phrasings are still running. Re-admit
  // the re-fused display objects after all sub-query awaits, immediately before
  // the only public multi-query return.
  const embedReceiptReader = await openHybridEmbedReceiptReader(vault, ctx.embedFile, matches);
  let currentMatches: SearchHybridHit[];
  try {
    currentMatches = await filterCurrentHybridHits(vault, matches, ctx.ftsIndex, embedReceiptReader);
  } finally {
    embedReceiptReader?.close();
  }

  return {
    query: queries.join(" | "),
    method: "rrf",
    k: RRF_K,
    signals_used: [...signalsUsed],
    ...(Object.keys(signalErrors).length > 0 ? { signal_errors: signalErrors } : {}),
    ...(reranked !== undefined ? { reranked } : {}),
    ...(recall === "relaxed"
      ? { recall_fallback: { applied: true as const, tfidf_min_score: HYBRID_TFIDF_RECALL_FLOOR } }
      : {}),
    total_candidates: bestHit.size,
    matches: currentMatches
  };
}

/**
 * Build a fixed-width snippet centered on a character index within `text`,
 * plus the 1-based line number where the match starts.
 *
 * Window is 60 chars before + `qLen` + 60 chars after, whitespace-collapsed,
 * with `…` truncation markers when the window is clipped at either end.
 * Used by {@link searchText} and {@link semanticSearch} to produce human-
 * readable evidence excerpts.
 *
 * @internal
 * @param text - The full text body to slice.
 * @param idx - Character offset of the match. Negative values return an
 *   empty snippet.
 * @param qLen - Length of the matched substring.
 * @returns `{ snippet, line }` — `line` is 0 if `idx < 0`.
 * @example
 * ```ts
 * sliceSnippet("Hello world, this is a long text", 6, 5);
 * // → { snippet: "Hello world, this is a long text", line: 1 }
 * ```
 */
/**
 * Case-fold a string while recording, for every folded code unit, the index in
 * the ORIGINAL string it came from.
 *
 * `String.prototype.toLowerCase()` is NOT length-preserving (`İ` U+0130 → `i̇`,
 * 1 code unit → 2; final-sigma; the German ẞ; …). So an offset obtained from
 * `original.toLowerCase().indexOf(needle)` is an index into the FOLDED string and
 * drifts past the true position in `original` by the cumulative expansion of
 * every fold-expanding char before the match. Feeding that drifted offset to
 * {@link sliceSnippet} mis-centres the window and miscounts the line number.
 *
 * Iterates by code POINT so a surrogate pair maps to the code-unit index where
 * the pair begins (matching `sliceSnippet`'s code-unit slicing). `map.length ===
 * folded.length`; `map[k]` is the original code-unit index of folded unit `k`.
 *
 * v3.11.0-rc.21 — the read/snippet-path siblings of the rc.18 `replaceLineOnce`
 * fold-offset class (found by the post-rc.20 re-sweep in `semanticSearch` +
 * `searchText`, where a folded offset was sliced against the original body).
 */
export function foldWithMap(original: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  let i = 0;
  while (i < original.length) {
    const cp = original.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const width = ch.length; // 1 or 2 UTF-16 code units
    const lo = ch.toLowerCase();
    for (let j = 0; j < lo.length; j++) {
      folded += lo[j];
      map.push(i);
    }
    i += width;
  }
  return { folded, map };
}

/**
 * Case-insensitive `indexOf` that returns the offset into the ORIGINAL string
 * (not the folded copy). `needleLower` must already be lower-cased. Returns -1
 * if not found. See {@link foldWithMap} for why the naive
 * `original.toLowerCase().indexOf(needle)` is wrong for length-changing folds.
 *
 * KNOWN COSMETIC LIMITATION (v3.11.1-rc.1, documented-accept) — `foldWithMap` folds the
 * haystack per CODE POINT (context-free), but `needleLower` here is the caller's
 * whole-string-`toLowerCase()` query token, which applies Greek word-final sigma
 * (`"ΟΔΟΣ"`→`"οδος"`, `ς`) while the body folds to `σ`. So a query token ending in a
 * capital Σ can return -1 and the snippet falls back to the note start instead of
 * centring on the hit. This is SNIPPET CENTRING ONLY — TF-IDF SCORING is unaffected
 * (query and document tokens are both whole-string-folded the same way upstream, so the
 * hit still ranks). The materially-harmful sibling (a SILENT under-replace in
 * `replace_in_notes`) was fixed in v3.11.1-rc.1 by folding the needle per code point
 * (`foldForMatch`, wildcard-match.ts); aligning the read path here would require re-folding the whole
 * TF-IDF token pipeline per code point (a scoring-path change) — disproportionate for a
 * snippet-window position, so the cosmetic residual is accepted and pinned by a contract test.
 */
export function foldedIndexOf(original: string, needleLower: string): number {
  if (needleLower === "") return 0;
  const { folded, map } = foldWithMap(original);
  const f = folded.indexOf(needleLower);
  return f < 0 ? -1 : (map[f] ?? -1);
}

export function sliceSnippet(text: string, idx: number, qLen: number): { snippet: string; line: number } {
  if (idx < 0) return { snippet: "", line: 0 };
  const before = Math.max(0, idx - 60);
  const after = Math.min(text.length, idx + qLen + 60);
  let snippet = text.slice(before, after).replace(/\s+/g, " ").trim();
  if (before > 0) snippet = `…${snippet}`;
  if (after < text.length) snippet = `${snippet}…`;
  const line = splitLines(text.slice(0, idx)).length;
  return { snippet, line };
}
