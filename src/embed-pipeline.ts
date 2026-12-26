// v3.8.0-rc.4 — embed pipeline helpers, extracted from src/server.ts.
//
// `embedSingleNote` (markdown) was introduced in rc.2; `embedSinglePdf`
// (PDF with [page: N] markers) in rc.3. Both lived in server.ts initially
// because that's where the bulk-sync functions (syncEmbedDb /
// syncPdfEmbedDb) called them from. But:
//
//   1. src/server.ts is in the `RESTRICTED_MODULES` list of the Class A
//      invariant in tests/no-internal-imports.test.ts (the "registration
//      boilerplate" rule), so tests couldn't unit-test these helpers
//      directly. They got covered only end-to-end via watcher chokidar
//      tests, which flake at ~25% locally due to debounce timing.
//
//   2. The helpers don't depend on any McpServer / tool-registry /
//      cli wiring — they're pure pipeline functions (vault + embedder
//      → rows). They belong with other infrastructure (vault, fts5,
//      embed-db, embeddings), not with the server boilerplate.
//
// rc.4 split the per-file helpers into this dedicated module. watcher.ts
// imports them directly, while tests/embed-pipeline.test.ts can exercise them
// without crossing the server-module boundary.
//
// rc.6 ARCH-1 — `buildEmbedText` moved here from server.ts to break the
// circular import (embed-pipeline → server → embed-pipeline that rc.4
// introduced). server.ts now re-exports it from here for backward compat
// so that src/index.ts and tests/late-chunking.test.ts see no API change.
//
// v3.12.0-rc.20 moves the bulk Markdown/PDF orchestration to embed-sync.ts.
// That module composes these per-file helpers and adds shared fail-soft /
// strict-completeness behavior; server.ts only re-exports the sync entrypoints
// for existing CLI and contributor-script imports.

import * as path from "node:path";
import type { loadEmbedder } from "./embeddings.js";
import { chunkContent } from "./fts5.js";
import { lookupFoldedAny } from "./name-fold.js";
import type { CachedNote, Vault } from "./vault.js";

/**
 * v3.9.0-rc.28 (external-audit M-2) — hard upper bound on the assembled
 * late-chunking embed text. Any embedding model truncates at its token budget
 * (the default `paraphrase-multilingual-MiniLM-L12-v2` at 128 tokens ≈ ~512
 * chars), so passing arbitrarily long text just wastes tokenizer work. This cap
 * (~2000 tokens, well above any model's window) bounds the worst case a large
 * opt-in `--late-chunk-context` could produce.
 *
 * FA-04 — this is now the per-chunk budget of LAST resort on both paths, not
 * only the contextual one: the default path never assembled context, but it was
 * never clamped either. Callers bound a whole note with `embedChunkBudget`
 * before reaching this value.
 */
export const MAX_EMBED_CHARS = 8000;

/** FA-04 — per-NOTE aggregate budget for the text handed to the embedder.
 *  `MAX_EMBED_CHARS` bounds one chunk; without an aggregate, a note with many
 *  chunks sends `chunkCount × MAX_EMBED_CHARS` characters in total, which
 *  grows with the note rather than with what a single embedding can use. The
 *  budget is shared evenly and capped per chunk, so ordinary notes are
 *  untouched and only pathologically large ones are bounded.
 *
 *  Sized against `MAX_CHUNK_CHARS` (4096) rather than picked: a chunk is at
 *  most 4096 characters, so a per-chunk share above that leaves the chunk's
 *  own text whole — as long as the breadcrumb and the separator fit into it
 *  too. `512_000 / 8000 = 64`, so a note of up to 64 chunks keeps the full
 *  budget; the chunk text itself starts being trimmed once the share falls
 *  below 4096 **plus** the breadcrumb and the two separator newlines, which
 *  for an ordinary breadcrumb is past ~125 chunks (~512 KB of note). */
export const MAX_EMBED_NOTE_CHARS = 512_000;

/** Floor on a single chunk's share of the note budget. A budget that reached
 *  zero would turn an embedding into a meaningless fragment, so the aggregate
 *  bound is `max(MAX_EMBED_NOTE_CHARS, chunkCount × this)`. */
export const MIN_EMBED_CHARS = 512;

/** The per-chunk budget a note with `chunkCount` chunks may spend. */
export function embedChunkBudget(chunkCount: number): number {
  if (!Number.isSafeInteger(chunkCount) || chunkCount <= 0) return MAX_EMBED_CHARS;
  return Math.max(MIN_EMBED_CHARS, Math.min(MAX_EMBED_CHARS, Math.floor(MAX_EMBED_NOTE_CHARS / chunkCount)));
}

/**
 * v2.15.0 — context-prefixed embedding text builder ("late-chunking-style"
 * context windowing). Pre-pends the document title + heading breadcrumb,
 * then includes a tail of the previous chunk + the chunk itself + a head
 * of the next chunk, all bounded so the multilingual model's 128-token
 * context budget isn't blown.
 *
 * Why: short standalone chunks ("Use Adam β=0.9, β=0.999") embed
 * identically across documents, losing the surrounding context that
 * disambiguates them. Adding ~50-100 chars of neighbor text + the
 * doc title + breadcrumb gives the bi-encoder enough signal to keep
 * cross-document semantic separation. Per Chroma 2024 + Jina AI's late
 * chunking blog: +2-5 NDCG@10 typical at zero new dep cost.
 *
 * Returns the concatenated text. When `contextChars` ≤ 0, returns the
 * legacy v2.1.0 form (just breadcrumb + chunk text), preserving
 * bit-for-bit behavior for users who don't opt in.
 *
 * v3.8.0-rc.6 ARCH-1 — moved here from server.ts to break circular import.
 */
export function buildEmbedText(
  chunks: ReadonlyArray<{ text: string; breadcrumb?: string }>,
  i: number,
  opts: { docTitle?: string; contextChars: number; budgetChars?: number }
): string {
  const c = chunks[i];
  if (!c) return "";
  // FA-04 — the clamp is a property of the INPUT, so it applies on both the
  // default and the contextual path. Previously the default path returned
  // `breadcrumb + text` with no limit at all: `MAX_EMBED_CHARS` was only ever
  // reached from the contextual overflow branch below. `budgetChars` lets the
  // caller impose a per-note aggregate budget.
  const budget = opts.budgetChars ?? MAX_EMBED_CHARS;
  // Clamp BEFORE concatenation, and cap the breadcrumb at half the budget: the
  // breadcrumb is navigable context, the chunk text is the signal being
  // embedded. Slicing the concatenation instead would let a pathological
  // breadcrumb (deeply nested headings) consume the whole budget and push the
  // chunk text out entirely — the chunk would then be embedded as pure
  // heading noise.
  //
  // FA-12 — and the cap must never be able to take the WHOLE budget. It used
  // to be `max(MIN_EMBED_CHARS, floor(budget / 2))`, and that floor defeated
  // the rule exactly where it mattered: at the budget floor (512, i.e. a note
  // of ≥ 1000 chunks) the cap WAS the budget, so a pathological breadcrumb
  // pushed the chunk text out entirely — the very outcome the comment above
  // promises to prevent. The breadcrumb is context, the chunk text is the
  // signal: the cap is half the budget, with no floor. At the default budget
  // (8000) the cap is 4000, exactly as before.
  const crumbCap = Math.floor(budget / 2);
  const crumb = c.breadcrumb && c.breadcrumb.length > crumbCap ? c.breadcrumb.slice(0, crumbCap) : c.breadcrumb;
  const core = crumb ? `${crumb}\n\n${c.text}` : c.text;
  if (opts.contextChars <= 0) {
    // Legacy v2.1.0 form — breadcrumb only.
    return core.slice(0, budget);
  }
  const parts: string[] = [];
  if (opts.docTitle) parts.push(`[doc: ${opts.docTitle}]`);
  if (crumb) parts.push(crumb);
  // Previous chunk tail — last N chars, trimmed at word boundary.
  const prev = chunks[i - 1];
  if (prev) {
    const tail = prev.text.slice(-opts.contextChars).replace(/^\S*\s/, "");
    if (tail.length > 0) parts.push(`… ${tail}`);
  }
  parts.push(c.text);
  // Next chunk head — first N chars, trimmed at word boundary.
  const next = chunks[i + 1];
  if (next) {
    const head = next.text.slice(0, opts.contextChars).replace(/\s\S*$/, "");
    if (head.length > 0) parts.push(`${head} …`);
  }
  const joined = parts.join("\n\n");
  if (joined.length <= budget) return joined;
  // v3.9.0-rc.28 (external-audit M-2) — a pathological `lateChunkContext` (e.g.
  // 4000) can assemble ~12K chars, far beyond any embedding model's token budget
  // (paraphrase-multilingual-MiniLM truncates at 128 tokens; the model would
  // discard the overflow anyway, wasting tokenizer work). Clamp: keep the CORE
  // chunk (+ breadcrumb) intact and drop the surrounding neighbor context, then
  // hard-cap.
  return core.slice(0, budget);
}

/**
 * Per-chunk row shape used by both embedSingleNote + embedSinglePdf.
 * Matches the row shape that EmbedDb.upsertNote accepts.
 */
export interface EmbedRow {
  chunkIndex: number;
  lineStart: number;
  lineEnd: number;
  textPreview: string;
  vector: Float32Array;
}

/**
 * Fail closed when an embedding result cannot support cosine-as-dot-product
 * retrieval.
 *
 * The embedder contract promises one finite, L2-normalized vector of the model
 * dimension per input. Checking that contract at the pipeline boundary keeps
 * NaN, Infinity, zero, wrong-size, and arbitrary-scale outputs out of both the
 * persistent database and strict benchmark evidence.
 *
 * @param vector Candidate embedding vector.
 * @param expectedDim Model dimension declared by the embedder.
 * @param context Human-readable source/chunk label for the error.
 * @throws {Error} When the vector is malformed or not L2-normalized.
 */
export function assertEmbeddingVector(vector: Float32Array, expectedDim: number, context: string): void {
  if (vector.length !== expectedDim) {
    throw new Error(`${context}: vector dim ${vector.length}, expected ${expectedDim}`);
  }
  let normSquared = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error(`${context}: vector contains a non-finite component`);
    normSquared += value * value;
  }
  if (!Number.isFinite(normSquared) || normSquared <= Number.EPSILON) {
    throw new Error(`${context}: vector norm must be finite and non-zero`);
  }
  if (normSquared < 0.998 || normSquared > 1.002) {
    throw new Error(`${context}: vector must be L2-normalized (norm²=${normSquared})`);
  }
}

/**
 * v3.8.0-rc.2 R-7 — embed-vector pipeline for a single markdown note.
 * Extracted from the inner loop of `syncEmbedDb` so both the bulk sync
 * and the runtime watcher can use the same chunking + embedding +
 * upsert path without duplicating logic.
 *
 * Returns null if the note has no body chunks (empty / whitespace-only
 * — caller should `db.deleteNote(relPath)` to drop any stale rows).
 *
 * v3.8.0-rc.4 — moved here from src/server.ts (see file header).
 */
export async function embedSingleNote(
  vault: Vault,
  embedder: Awaited<ReturnType<typeof loadEmbedder>>,
  entry: { relPath: string; absPath: string; mtimeMs: number },
  opts: {
    lateChunkContext?: number;
    /**
     * Optional note snapshot already read by the caller. The watcher uses this
     * to derive lexical and semantic rows from one captured file generation
     * instead of re-reading the path after an awaited embedding boundary.
     */
    preReadNote?: CachedNote;
  } = {}
): Promise<{ chunks: number; rows: EmbedRow[] } | null> {
  const contextChars = opts.lateChunkContext ?? 0;
  const note = opts.preReadNote ?? (await vault.readNote(entry.absPath, entry.mtimeMs));
  if (note.mtimeMs !== entry.mtimeMs) {
    throw new Error(
      `pre-read note generation mismatch for ${entry.relPath}: snapshot mtime ${note.mtimeMs}, expected ${entry.mtimeMs}`
    );
  }
  const chunks = chunkContent(note.parsed.body, undefined, false);
  if (chunks.length === 0) return null;
  // v3.10.0-rc.17 (audit M1) — we chunk the BODY (frontmatter stripped) to keep
  // YAML out of the vectors, but `chunkContent` line numbers are then body-
  // relative. Shift them to FILE-absolute (matching the FTS5 index, which chunks
  // full content) so deep-link `line_start`/`line_end` point at the right line
  // in notes with frontmatter. `bodyStartLine` is 1 (offset 0) without frontmatter.
  const lineOffset = note.parsed.bodyStartLine - 1;
  // v3.11.0-rc.13 (rc.12-audit, embed-title sibling of AUD-03) — fold the `title` KEY so a
  // case/NFC-variant `Title:` property still seeds the embedding context (instead of
  // silently falling back to the file basename → weaker semantic-search signal).
  const docTitle =
    (lookupFoldedAny(note.parsed.frontmatter ?? {}, ["title"]) as string | undefined) ||
    path.basename(entry.relPath, ".md");
  const embedTexts = chunks.map((_c, i) =>
    buildEmbedText(chunks, i, {
      docTitle: typeof docTitle === "string" ? docTitle : undefined,
      contextChars,
      budgetChars: embedChunkBudget(chunks.length)
    })
  );
  const vectors = await embedder.embed(embedTexts);
  if (vectors.length !== chunks.length) {
    throw new Error(`embedder returned ${vectors.length} vectors for ${chunks.length} chunks of ${entry.relPath}`);
  }
  const rows = chunks.map((c, i) => {
    const vector = vectors[i];
    if (!vector) throw new Error(`embedder returned no vector for chunk ${i} of ${entry.relPath}`);
    assertEmbeddingVector(vector, embedder.model.dim, `${entry.relPath} chunk ${i}`);
    return {
      chunkIndex: i,
      lineStart: c.lineStart + lineOffset,
      lineEnd: c.lineEnd + lineOffset,
      textPreview: c.text.slice(0, 480),
      vector
    };
  });
  return { chunks: chunks.length, rows };
}

/**
 * v3.8.0-rc.3 R-7 (continuation) — embed-vector pipeline for a single
 * PDF file. Mirrors `embedSingleNote` but reads PDF bytes + extracts
 * text via pdfjs + joins pages with `[page: N]` markers before chunking.
 *
 * Returns null in two cases:
 *   - PDF is image-only (`hasText === false`); caller should
 *     `db.deleteNote(relPath)` to drop stale rows (round-22 H-4 fix).
 *   - PDF body chunks to zero (rare; would indicate all pages empty
 *     even after concatenation).
 *
 * v3.8.0-rc.4 — moved here from src/server.ts (see file header).
 */
export async function embedSinglePdf(
  vault: Vault,
  embedder: Awaited<ReturnType<typeof loadEmbedder>>,
  entry: { relPath: string; absPath: string; mtimeMs: number },
  opts: {
    lateChunkContext?: number;
    /**
     * v3.9.0-rc.1 — optional pre-extracted pages (e.g. from OCR). When
     * provided, skips the cheap pdfjs text extraction step entirely
     * and uses the supplied text directly. Each page needs `pageNumber`
     * + `text`. Caller is responsible for the source — common case is
     * `extractPdfWithOcr()` for image-only / scanned PDFs that pdfjs
     * can't read text from but Tesseract can. A supplied `failed` status is
     * rejected before chunking so incomplete evidence cannot be embedded.
     *
     * Supplying this for a PDF that pdfjs CAN read text from is also
     * valid (e.g. an explicit OCR re-pass for higher-quality
     * embeddings); we don't second-guess the caller.
     */
    preExtractedPages?: ReadonlyArray<{
      pageNumber: number;
      text: string;
      status?: "ok" | "empty" | "failed";
    }>;
  } = {}
): Promise<{ chunks: number; rows: EmbedRow[] } | null> {
  const contextChars = opts.lateChunkContext ?? 0;
  // v3.9.0-rc.1 — fast path: caller already extracted text (e.g. via
  // OCR), skip the pdfjs read+extract. Empty pre-extracted list is
  // treated the same as image-only (caller drops rows).
  let pagesForEmbed: ReadonlyArray<{ pageNumber: number; text: string }>;
  if (opts.preExtractedPages) {
    if (opts.preExtractedPages.length === 0) return null;
    const failedPages = opts.preExtractedPages
      .filter((page) => page.status === "failed")
      .map((page) => page.pageNumber);
    if (failedPages.length > 0) {
      throw new Error(
        `enquire PDF embed: incomplete pre-extracted page evidence; failed page(s): ${failedPages
          .slice(0, 8)
          .join(", ")}`
      );
    }
    pagesForEmbed = opts.preExtractedPages;
  } else {
    const { assertPdfPagesComplete, extractPdfText } = await import("./pdf.js");
    const buf = await vault.readBinaryFile(entry.absPath);
    const extracted = await extractPdfText(buf);
    assertPdfPagesComplete(extracted.pages);
    if (!extracted.hasText) return null; // image-only scan — caller drops rows
    pagesForEmbed = extracted.pages;
  }
  // Join pages with [page: N] markers so embeddings carry page-citation context.
  const joined = pagesForEmbed.map((p) => `[page: ${p.pageNumber}]\n${p.text}`).join("\n\n");
  const chunks = chunkContent(joined, undefined, false);
  if (chunks.length === 0) return null;
  const docTitle = path.basename(entry.relPath, ".pdf");
  const embedTexts = chunks.map((_c, i) =>
    buildEmbedText(chunks, i, { docTitle, contextChars, budgetChars: embedChunkBudget(chunks.length) })
  );
  const vectors = await embedder.embed(embedTexts);
  if (vectors.length !== chunks.length) {
    throw new Error(`embedder returned ${vectors.length} vectors for ${chunks.length} chunks of ${entry.relPath}`);
  }
  const rows = chunks.map((c, i) => {
    const vector = vectors[i];
    if (!vector) throw new Error(`embedder returned no vector for chunk ${i} of ${entry.relPath}`);
    assertEmbeddingVector(vector, embedder.model.dim, `${entry.relPath} chunk ${i}`);
    return {
      chunkIndex: i,
      lineStart: c.lineStart,
      lineEnd: c.lineEnd,
      textPreview: c.text.slice(0, 480),
      vector
    };
  });
  return { chunks: chunks.length, rows };
}
