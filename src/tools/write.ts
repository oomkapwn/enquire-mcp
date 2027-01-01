import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  advanceFence,
  createFenceListContext,
  type FenceState,
  fenceInputLine,
  foldFenceListContext
} from "../fence.js";
import {
  acceptedFrontmatterLineCount,
  explicitKeysNeedingRewrite,
  hasUnterminatedFrontmatterBlock,
  parseFrontmatter,
  stringifyFrontmatter,
  stringifyFrontmatterPreservingUntouchedKeys
} from "../frontmatter.js";
import { foldName, foldTag, lookupFoldedAny } from "../name-fold.js";
import { parseNote, type Wikilink } from "../parser.js";
import { resolvePeriodicNoteName } from "../periodic.js";
import type { FileEntry, IndeterminateAppend, Vault } from "../vault.js";
import { toVaultSlashPath } from "../vault-path-policy.js";
import { foldForMatch, splitLinesWithEnds, stripTrailingSlashes } from "../wildcard-match.js";
import { throwIfWriteAborted, WriteRequestAbortedError } from "../write-lifecycle.js";
import { findBestMatch, indexFor, stripMd } from "./meta.js";

/**
 * Request-lifecycle options accepted by rollback-capable batch write tools.
 */
export interface WriteOperationOptions {
  /** MCP request cancellation signal. Aborted batch effects are rolled back, or any incomplete compensation is reported. */
  signal?: AbortSignal;
}

interface NoteSnapshot {
  path: string;
  before: string | Buffer;
  /**
   * What this operation expects to find at `path` when the snapshot is
   * restored, as the SHA-256 hex digest of the bytes it published there;
   * `null` when the path must be vacant, or `undefined` when no precondition
   * is known (L4-04). A digest, never the bytes: a whole-vault batch would
   * otherwise retain the rewritten content of every committed file until the
   * batch ends (L7-01), and the restore only ever tests equality.
   */
  expectedSha256?: string | null;
}

/** SHA-256 hex digest of `bytes` — the compact form a snapshot expectation is kept in (L7-01). */
function snapshotDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Digest of what a forward write published at a path: exact bytes for a byte snapshot, UTF-8 for a string. */
function publishedDigest(content: string | Buffer): string {
  return snapshotDigest(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
}

/**
 * Current bytes at `relPath`, or `null` when the path is absent.
 *
 * Reads through `Vault.readBinaryFile`, which bypasses the mtime-keyed read
 * cache, so an out-of-process edit is always visible here. `ENOENT` and
 * `ENOTDIR` prove absence; every other errno propagates so the caller fails
 * closed instead of treating an unreadable path as unchanged.
 *
 * @param vault - The vault to read from.
 * @param relPath - Vault-relative path to inspect.
 * @returns The exact bytes on disk, or `null` when nothing is there.
 */
async function readSnapshotTargetBytes(vault: Vault, relPath: string): Promise<Buffer | null> {
  try {
    return await vault.readBinaryFile(relPath);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

/**
 * Whether `bytes` decode as UTF-8 without a replacement character. Runs only on
 * the mismatch path of {@link assertSnapshotStillCurrent}, where the answer
 * separates "this file cannot be rewritten losslessly" from "another process
 * changed it".
 */
function decodesAsUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * A rollback snapshot must address exactly the file it was captured from.
 *
 * `Vault.writeNoteContent` normalizes the path it is handed — it trims it
 * (`src/vault.ts`), then appends `.md` when the extension is missing — while
 * `Vault.renameFile` does not normalize its destination at all. So a destination
 * name that differs from its normalized form, such as a leading-space
 * ` Dest.md`, is reachable through a rename but can never be written through the
 * write path. Restoring its snapshot would silently land those bytes in
 * `Dest.md`, overwriting an unrelated note, and then report a successful
 * rollback. A name the write path cannot address is not recoverable; say so
 * instead of writing somewhere else.
 *
 * Reachable only since FA-01 made the atomic-overwrite transport inherit its
 * target's admission. Before it, the transport tmp of a name that normalizes
 * away was refused by the note's own filter, so the misaddressed write could
 * not happen — it failed loudly by accident rather than by design.
 *
 * The refusal is about the ADDRESS, never about the bytes: `restoreNoteSnapshots`
 * preserves a refused snapshot under `.enquire-rollback/` and names that copy
 * in its failure entry, so a destination the write path cannot address is still
 * recoverable (L4-01).
 */
function assertRestorableSnapshotPath(relPath: string): void {
  if (relPath !== relPath.trim()) {
    throw new Error(`Refusing to restore snapshot — "${relPath}" is not the canonical path of its own file`);
  }
}

/**
 * Restore each snapshot onto its own path, in reverse commit order.
 *
 * A snapshot whose ordinary restore fails is NEVER simply dropped: its captured
 * bytes go to the append-only `.enquire-rollback/` namespace and the returned
 * failure entry names that copy (L4-01). This covers every restore failure —
 * a path the write path cannot address, a leaf symlink, a permission or I/O
 * error — because in each case the bytes exist only in this process's memory
 * once the forward mutation has committed. A failed recovery write is reported
 * as such: the entry then says the snapshot is not recoverable and carries the
 * underlying cause, so no caller can read a partial rollback as a clean one.
 *
 * A restore is itself an overwrite, so it is subject to the same external-edit
 * rule as the forward write (L4-04): when the snapshot names what the
 * operation left at `path` — the SHA-256 digest of the bytes it published, or
 * `null` for a path it vacated — the restore is withheld unless the path still
 * holds exactly that. An edit made after this operation wrote the file is
 * therefore never destroyed by its own rollback; the snapshot bytes go to
 * recovery instead. A vacated path is recreated EXCLUSIVELY, so an occupant
 * that appears between the check and the write cannot be overwritten either:
 * the create fails and the snapshot goes to recovery.
 *
 * @param vault - The vault the snapshots were captured from.
 * @param snapshots - Captured `{ path, before, expectedSha256 }` entries, in commit order.
 * @returns One failure entry per snapshot that was not restored in place.
 */
async function restoreNoteSnapshots(vault: Vault, snapshots: readonly NoteSnapshot[]): Promise<string[]> {
  const failures: string[] = [];
  for (const snapshot of [...snapshots].reverse()) {
    try {
      assertRestorableSnapshotPath(snapshot.path);
      const expected = snapshot.expectedSha256;
      if (expected !== undefined) {
        const current = await readSnapshotTargetBytes(vault, snapshot.path);
        const unchanged =
          expected === null ? current === null : current !== null && snapshotDigest(current) === expected;
        if (!unchanged) {
          throw new Error("the file changed on disk after this operation wrote it (external edit)");
        }
      }
      const exclusive = expected === null;
      if (Buffer.isBuffer(snapshot.before)) {
        await vault.restoreFileBytesPublic(snapshot.path, snapshot.before, { exclusive });
      } else {
        await vault.writeNote(snapshot.path, snapshot.before, { overwrite: !exclusive });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const bytes = Buffer.isBuffer(snapshot.before) ? snapshot.before : Buffer.from(snapshot.before, "utf8");
      let recoveryRel: string | null = null;
      let recoveryFailure: string | null = null;
      try {
        recoveryRel = await vault.writeRollbackRecoveryPublic(snapshot.path, bytes);
      } catch (recoveryErr) {
        recoveryFailure = recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr);
      }
      failures.push(
        recoveryRel !== null
          ? `${snapshot.path}: ${reason} — snapshot NOT restored; its bytes are saved at ${recoveryRel}`
          : `${snapshot.path}: ${reason} — snapshot NOT restored and NOT recoverable` +
              (recoveryFailure !== null ? ` (recovery write failed: ${recoveryFailure})` : "")
      );
    }
  }
  return failures;
}

function isRenamePrecommitError(err: unknown): boolean {
  return err instanceof Error && (err.name === "RenameDestinationChangedError" || err.name === "RenamePrecommitError");
}

function throwCancelledAfterRollback(operation: string, signal: AbortSignal | undefined, failures: string[]): never {
  if (failures.length > 0) {
    throw new Error(
      `${operation}: request cancelled, but rollback failed for ${failures.length} file(s): ${failures.join("; ")}`,
      { cause: signal?.reason }
    );
  }
  throw new WriteRequestAbortedError(`${operation}: request cancelled; committed changes rolled back`, signal?.reason);
}

// Kept after the rollback helpers on purpose: the K-3 structural scan derives an
// exported fn's body as "signature → next top-level export", so a read-only
// guard placed above the non-exported rollback helpers would be attributed
// their vault write call and be reported as an untracked write handler.
/**
 * Refuse a snapshot-derived write when the target no longer holds the bytes
 * the plan was computed from (L4-04).
 *
 * The bulk tools plan from content they read once and publish later. An
 * out-of-process writer — Obsidian, a sync service, another server — can save
 * the same note in between, and an unconditional `overwrite: true` would
 * silently discard that edit. The comparison is on exact bytes, so it does not
 * depend on timestamp granularity.
 *
 * G-01 — byte inequality has two very different causes, and the message names
 * the one that applies. A file that is not valid UTF-8 can never re-encode to
 * the bytes the plan read, so before this distinction such a file was reported
 * as "changed on disk" with a re-run advice that could never succeed. It is now
 * reported as what it is: the tool rewrites UTF-8 text only, and rewriting this
 * file would change its bytes, so nothing is written to it.
 *
 * @param vault - The vault to read from.
 * @param relPath - Vault-relative path the plan intends to overwrite.
 * @param expected - Bytes the plan read from this path.
 * @throws {Error} When the path no longer holds exactly `expected`, or when it
 *   is not valid UTF-8 and therefore cannot be rewritten losslessly.
 */
export async function assertSnapshotStillCurrent(
  vault: Vault,
  relPath: string,
  expected: string | Buffer
): Promise<void> {
  const current = await readSnapshotTargetBytes(vault, relPath);
  const expectedBytes = Buffer.isBuffer(expected) ? expected : Buffer.from(expected, "utf8");
  if (current?.equals(expectedBytes)) return;
  if (
    current !== null &&
    !Buffer.isBuffer(expected) &&
    !decodesAsUtf8(current) &&
    current.toString("utf8") === expected
  ) {
    throw new Error(
      `Refusing to overwrite ${relPath} — it is not valid UTF-8, and this tool rewrites UTF-8 text only; ` +
        `rewriting it would change its bytes. Nothing was written to it. Convert the file to UTF-8 by hand first.`
    );
  }
  throw new Error(
    `Refusing to overwrite ${relPath} — it changed on disk after this operation read it; ` +
      `nothing was written to it. Re-run the operation to plan from its current content.`
  );
}

/**
 * Create a new note (or overwrite an existing one) with optional YAML
 * frontmatter.
 *
 * Frontmatter is serialized via the shared `stringifyFrontmatter` (js-yaml
 * underneath), so values like dates / lists / pipe-containing strings round-trip cleanly without
 * the hand-rolled-YAML corruption the old composer suffered. WRITE TOOL —
 * only registered when the server is started with `--enable-write`.
 *
 * @param vault - The vault. Must allow writes (`vault.writeEnabled` is true).
 * @param args - `path` is the vault-relative target. `content` is the body
 *   (frontmatter prepended automatically). `frontmatter` is the optional YAML.
 *   `overwrite` defaults to false — set true to replace an existing note.
 * @returns `{ path, mtime, bytes }` — resolved vault-relative path, ISO
 *   mtime, and UTF-8 byte size of the written file.
 * @throws {Error} If the vault is read-only, the destination exists and
 *   `overwrite` is not true, the path is excluded by the vault visibility
 *   policy, or the path is not canonical — leading or trailing whitespace
 *   would land the write on a different file, so it is refused.
 * @throws {VaultPathError} If the path traverses outside the vault root.
 * @example
 * ```ts
 * const r = await createNote(vault, {
 *   path: "Posts/2026/Hybrid-Retrieval.md",
 *   frontmatter: { status: "draft", tags: ["retrieval", "rag"] },
 *   content: "# Hybrid Retrieval\n\nBM25 + embeddings...",
 *   overwrite: false
 * });
 * console.log(r.path, r.bytes);
 * ```
 */
export async function createNote(
  vault: Vault,
  args: { path: string; content: string; frontmatter?: Record<string, unknown>; overwrite?: boolean }
): Promise<{ path: string; mtime: string; bytes: number }> {
  await vault.ensureExists();
  const body = composeNote(args.frontmatter, args.content);
  const result = await vault.writeNote(args.path, body, { overwrite: args.overwrite });
  return {
    path: result.relPath,
    mtime: new Date(result.mtimeMs).toISOString(),
    bytes: result.bytes
  };
}

/**
 * Append content to the end of an existing note, with a configurable
 * separator.
 *
 * Resolves the target by path or title (same fuzzy-match as wikilinks). The
 * default separator is `"\n\n"` — a blank line — so appends read as a new
 * paragraph. Pass `separator: ""` for raw concatenation. WRITE TOOL — only
 * registered when the server is started with `--enable-write`.
 *
 * @param vault - The vault. Must allow writes.
 * @param args - One of `path` or `title` is required. `content` is the
 *   text to append. `separator` defaults to `"\n\n"`.
 * @returns `{ path, mtime, appended_bytes }` including the separator when
 *   confirmed. Otherwise `{ path, outcome: "indeterminate", reason }` with
 *   `recovery_path` or `recovery_error`. Inspect the note before retrying.
 * @throws {Error} If the vault is read-only, the target can't be resolved,
 *   or the requested `path` names a file that is not a Markdown note.
 * @throws {VaultPathError} If `path` resolves outside the vault.
 * @example
 * ```ts
 * await appendToNote(vault, {
 *   path: "Journal/2026-05-15.md",
 *   content: "Afternoon: shipped v3.6.0-rc.3",
 *   separator: "\n\n## "
 * });
 * ```
 */
export async function appendToNote(
  vault: Vault,
  args: { path?: string; title?: string; content: string; separator?: string }
): Promise<{ path: string; mtime: string; appended_bytes: number } | ({ path: string } & IndeterminateAppend)> {
  await vault.ensureExists();
  // v3.7.16 P2-13 — write-side resolution refuses to silently mutate
  // when the title matches multiple notes.
  // v4.0.0 (audit № 1, finding 1) — and resolves ONLY the canonical
  // Markdown path, so the file read and the file appended are the same.
  const target = await resolveTarget(vault, args, {
    strictOnAmbiguousTitle: true,
    requireMarkdownTarget: true
  });
  // v4.0.0 (post-review note) — `Vault.appendNote` addresses the path it is
  // given verbatim: it neither trims it nor appends `.md`, so a padded name
  // resolves to itself and the append lands in exactly that file. The FA-11
  // canonicality refusal belongs to `writeNoteContent`, which TRIMS and would
  // therefore address a different file; refusing here would refuse a name this
  // primitive can address. `requireMarkdownTarget` still keeps the target a
  // Markdown note.
  const sep = args.separator ?? "\n\n";
  const result = await vault.appendNote(target.absPath, sep + args.content);
  if ("outcome" in result) {
    const { outcome, reason } = result;
    const base = { path: result.relPath, outcome, reason };
    return "recovery_path" in result
      ? { ...base, recovery_path: result.recovery_path }
      : { ...base, recovery_error: result.recovery_error };
  }
  return {
    path: result.relPath,
    mtime: new Date(result.mtimeMs).toISOString(),
    appended_bytes: result.appended_bytes
  };
}

// ─── obsidian_rename_note (v1.1 rollback-aware rename + backlink rewrite) ───
// Closes the longstanding "renaming a note breaks all backlinks" pain. Walks
// every other note in the vault, finds wikilinks/embeds whose findBestMatch
// resolves to the source file, rewrites only those literals (preserving
// `|alias`, `#section`, `^block`, and the user's chosen path-qualification),
// then commits the classified file move before backlink writes. dry_run
// returns the same plan without touching the disk.

/**
 * Per-file entry of the {@link renameNote} rewrite plan.
 *
 * `before` / `after` carry the full file contents in the planning phase;
 * they are trimmed to empty strings in the public response (callers get
 * just the per-file `rewrites` count).
 */
export interface RenameProposal {
  /** Vault-relative path of the file whose links were rewritten. */
  path: string;
  /** Number of distinct wikilink/embed literals rewritten in this file. */
  rewrites: number;
  /** Original content (empty in the trimmed response). */
  before: string;
  /** Rewritten content (empty in the trimmed response). */
  after: string;
}

/**
 * Envelope returned by {@link renameNote}.
 *
 * `total_links_rewritten` is the sum across `files_updated`. `dry_run` echoes
 * the input so the caller can detect a forgotten flag.
 */
export interface RenameNoteResult {
  /** Source path (with `.md`). */
  from: string;
  /** Destination path (with `.md`). */
  to: string;
  /** Whether the file system was actually mutated. */
  dry_run: boolean;
  /** Per-file rewrites. The source file is the last entry, at its NEW path. */
  files_updated: RenameProposal[];
  /** Sum of `rewrites` across `files_updated`. */
  total_links_rewritten: number;
}

/**
 * Rollback-aware note rename with cross-vault backlink rewrite.
 *
 * Closes the longstanding "renaming breaks all backlinks" pain point. Walks
 * every note, finds wikilinks / embeds whose `findBestMatch` resolves to the
 * source file, rewrites only those literals (preserving `|alias`, `#section`,
 * `^block`, and the user's path-qualification convention), then commits the
 * file through Vault's classified exclusive/overwrite path. `dry_run` returns
 * the same plan without touching disk.
 *
 * Self-references inside the renamed file are also rewritten in the same
 * pass — the file ships with no broken self-links. For a case-only spelling
 * of the same canonical directory entry, the shared source/destination entry
 * stays in that source rewrite plan; only a distinct destination entry is
 * excluded. A distinct hardlink destination fails closed because byte-level
 * rollback cannot restore link topology. v3.7.13 M1 — write
 * order is recoverable: (1) rewrite source content at OLD path → (2) perform
 * the classified move before any backlink writes → (3) rewrite
 * backlink-bearing files after the destination exists. Guaranteed precommit
 * validation failures restore the rewritten source snapshot; later
 * partial backlink failures retain the resumable ordering. This is not a
 * transactional guarantee against out-of-process check/use or ABA races.
 * L4-04 — every snapshot-derived write and every compensating restore now
 * verifies the exact bytes it expects at its target first and refuses when an
 * out-of-process edit intervened, so an intervening edit is reported instead
 * of being silently overwritten. The residual window is the one between that
 * verification and the write itself.
 * L4-08 — backlink and self-reference rewrites now replace only the source
 * span the parser admitted for each link (`sourceStart` / `sourceEnd`), so
 * matching text inside inline code, in a YAML frontmatter value, or in a prose
 * example stays verbatim. A link to the renamed note whose span cannot be
 * located exactly refuses the rename before any write.
 * L4-10 — every admitted link that currently resolves to a note is checked
 * against the vault AS IT WILL BE after the move. A rewritten link that would
 * not resolve to the renamed note itself, and an untouched link that would
 * resolve to a different note or become ambiguous, both refuse the whole rename
 * before the first write instead of merging two destinations irreversibly.
 * Three cases are deliberately NOT refused, because none of them moves an
 * existing link to a different note: a link that resolves to nothing today (the
 * rename may make it live), a link that stops resolving, and a link into a
 * destination an explicit `overwrite` replaces.
 * B-01 — the content this rename would leave behind is also proved to READ
 * BACK as the plan intends: it is parsed again by the canonical parser, and
 * the rename refuses before the first write when a rewritten literal would not
 * be admitted as a link carrying the intended raw text and target, when a link
 * to the renamed note that already carries the new raw text (and is therefore
 * not rewritten) would not read back as the target the planner resolved for
 * it, when a link this rename does not touch would stop reading back the same
 * way, or when the note would admit a different number of links. A destination
 * name whose wikilink form does not survive that read — `|`, `#`, `^`, `]`, a
 * line break, edge whitespace, or a backtick that pairs with code elsewhere in
 * the note — is therefore refused instead of producing a link that points
 * somewhere else while the tool reports success.
 * Pre-v3.7.13 the order was (backlinks → source → rename), which left
 * backlinks rewritten to the NEW name pointing at a phantom destination
 * when the rename step failed.
 * WRITE TOOL — only registered when `--enable-write` is passed.
 *
 * @param vault - The vault. Must allow writes.
 * @param args - `from` and `to` are vault-relative paths (with or without
 *   `.md`). `dry_run` defaults to false — when true, returns the plan
 *   without writing. `overwrite` defaults to false — when true, allows
 *   replacing an existing destination.
 * @param options - Optional MCP cancellation signal. Under a stable
 *   out-of-process filesystem identity, cancellation during the apply phase
 *   restores rewritten backlinks, source path/content, and a snapshotted
 *   overwritten destination before rejecting. A two-step exclusive move that
 *   publishes its destination but cannot remove its source is reported as an
 *   incomplete rollback rather than a successful cancellation. The planning
 *   receipt narrows but cannot eliminate an out-of-process check/use or ABA race.
 * @returns A {@link RenameNoteResult} with per-file rewrites and totals.
 * @throws {Error} If source doesn't exist, the source is a symlink, a distinct
 *   destination exists and
 *   `overwrite` is false, source equals destination, destination is a distinct
 *   hardlink, destination identity is unproven or changed, destination is
 *   privacy-excluded, a link to the renamed note cannot be located exactly
 *   in a file that references it (L4-08), a link would resolve to a
 *   different note after the rename (L4-10), the note this rename would
 *   leave behind would not read back as the plan intends (B-01), or a note
 *   this rename would write would exceed the vault's per-file byte cap
 *   (A2-17 — the whole rename is refused before the first write, in `dry_run`
 *   as in apply).
 * @throws {VaultPathError} If either path resolves outside the vault.
 * @example
 * ```ts
 * // Preview first
 * const plan = await renameNote(vault, {
 *   from: "Inbox/draft-1.md",
 *   to: "Posts/Hybrid Retrieval.md",
 *   dry_run: true
 * });
 * console.log(`Would update ${plan.files_updated.length} files`);
 *
 * // Apply
 * await renameNote(vault, { from: "Inbox/draft-1.md", to: "Posts/Hybrid Retrieval.md" });
 * ```
 */
export async function renameNote(
  vault: Vault,
  args: { from: string; to: string; dry_run?: boolean; overwrite?: boolean },
  options: WriteOperationOptions = {}
): Promise<RenameNoteResult> {
  await vault.ensureExists();
  const dryRun = args.dry_run === true;
  const fromRelNorm = args.from.toLowerCase().endsWith(".md") ? args.from : `${args.from}.md`;
  const toRelNorm = args.to.toLowerCase().endsWith(".md") ? args.to : `${args.to}.md`;

  // Resolve from (must exist) — vault.stat() rejects traversal + excluded paths
  // and confirms the file is real. resolveInside() is the public wrapper for
  // the same path-normalization logic without an existence check.
  const fromAbsCheck = vault.resolveInside(fromRelNorm);
  await vault.stat(fromAbsCheck); // physical containment + privacy before canonicalization I/O.
  // L4-03 — a symlinked SOURCE is refused before canonicalization follows it.
  // Otherwise the forward move mutates the symlink's physical target, leaves
  // the named path dangling, and a cancelling reverse move restores that target
  // under a different name. `Vault.renameFile` refuses a symlinked source
  // authoritatively, but it only sees the canonical path computed below, so
  // this pre-canonicalization probe is what closes the alias case — and it
  // keeps the refusal ahead of the O(N) rewrite plan.
  await vault.assertRenameSourceNotSymlinkPublic(fromAbsCheck);
  const fromRel = await vault.canonicalRelForPrivacyCheckPublic(fromAbsCheck);
  const fromAbs = vault.resolveInside(fromRel);
  await vault.stat(fromAbs); // re-check after canonicalization — fail closed on a path race.
  // Validate to-path early so we don't do O(N) work then fail.
  // v3.7.16 P1-6 sibling — use the canonical-case form so case-insensitive
  // FS variants (`personal/x.md` vs `Personal/x.md`) don't slip past the
  // fast-fail and waste an O(N) backlink-rewrite walk before `renameFile`
  // catches them with the same canonical check.
  const toAbsCheck = vault.resolveInside(toRelNorm);
  const toRelCheck = vault.toRel(toAbsCheck);
  const lexicalRenameReason = vault.exclusionReason(toRelCheck);
  if (lexicalRenameReason) {
    throw new Error(`Refusing to rename — destination is excluded by ${lexicalRenameReason}: ${toRelCheck}`);
  }
  if (fromRel === toRelCheck) {
    throw new Error(`from and to are the same path: ${fromRel}`);
  }
  const renameDestination = await vault.classifyRenameDestinationPublic(fromAbs, toAbsCheck);
  const canonicalToRel = renameDestination.canonicalRel;
  const renameReason = vault.exclusionReason(canonicalToRel);
  if (renameReason) {
    // v2.0.0-beta.2 P1 fix: distinguish allowlist-vs-denylist same as
    // writeNote and Vault.renameFile do. Pre-fix the message always blamed
    // --exclude-glob even when --read-paths was the reason.
    throw new Error(`Refusing to rename — destination is excluded by ${renameReason}: ${toRelCheck}`);
  }
  if (renameDestination.kind === "distinct-hardlink") {
    throw new Error(`Refusing to rename — destination is a distinct hardlink entry: ${toRelCheck}`);
  }
  if (renameDestination.kind === "unproven") {
    throw new Error(
      `Refusing to rename — destination identity is unproven (${renameDestination.reason}): ${toRelCheck}`
    );
  }
  if (!args.overwrite && renameDestination.kind === "distinct") {
    throw new Error(`Destination already exists: ${toRelCheck} (pass overwrite=true to replace)`);
  }

  let destinationBefore: NoteSnapshot | null = null;
  if (args.overwrite && renameDestination.kind === "distinct") {
    // Rollback bytes must bypass readNote's mtime-keyed LRU. The mutation-boundary
    // receipt recheck below binds this uncached snapshot to the planned entry.
    destinationBefore = { path: canonicalToRel, before: await vault.readBinaryFile(toAbsCheck) };
  }
  const newBasename = stripMd(path.basename(toRelNorm));
  const newDir = toVaultSlashPath(path.dirname(toRelNorm));
  const entries = await vault.listMarkdown();
  const isDestinationEntry = (entry: FileEntry): boolean =>
    entry.absPath === toAbsCheck || vault.toRel(entry.absPath) === canonicalToRel;

  // L4-10 — the vault as it will be AFTER the move, so every link that currently
  // resolves to a note is checked against that state before a byte is written.
  // `findBestMatch` resolves a bare target by basename and prefers the
  // candidate in the referencing note's own folder, so a rewritten `[[Bar]]`
  // could silently start pointing at a DIFFERENT `Bar.md` once the renamed note
  // joins the candidates — and an untouched `[[Bar]]` that resolves today could
  // start pointing at the renamed note. Both are refused before any write; the
  // three exemptions are documented on planLinkTargetAfterRename.
  const postRenameModel = buildPostRenameModel(entries, {
    fromAbs,
    toAbs: toAbsCheck,
    canonicalToRel,
    newBasename,
    newDir,
    isDestination: isDestinationEntry
  });

  // Build the rewrite plan. INCLUDES the source file itself so that any
  // self-references (e.g. `[[Foo]]` inside `Foo.md`) are also rewritten —
  // otherwise the renamed file would ship with a broken self-link. The source
  // is rewritten in place at the OLD path; renameFile then commits those bytes
  // to the new path before any backlink-bearing peer is changed.
  const plan: RenameProposal[] = [];
  let totalRewrites = 0;
  let sourcePlan: RenameProposal | null = null;
  for (const e of entries) {
    throwIfWriteAborted(options.signal);
    const isSource = e.absPath === fromAbs;
    // v3.10.0-rc.60 (WRITE-1, data-loss) — a DISTINCT DESTINATION must be excluded from the
    // backlink-rewrite plan: under overwrite=true, `renameFile` moves the SOURCE content
    // onto the destination path, so writing the destination's PRE-rename (rewritten) content
    // back afterwards would clobber the just-moved source (silent data loss when the
    // destination backlinks the source). The destination's post-rename content IS the source
    // (its self-refs already fixed via sourcePlan), so there is nothing to rewrite there.
    // v3.11.0-rc.8 (pre-promotion audit LOW) — also match against the destination's
    // REALPATH-canonical rel (`canonicalToRel`, already computed for the privacy check).
    // `toAbsCheck` carries the USER's case while `e.absPath` is the on-disk (canonical)
    // case from readdir, so on a case-insensitive FS (macOS/Windows) a case-variant `to`
    // (e.g. `Posts/Existing.md` for on-disk `posts/existing.md`) slipped the bare `===`
    // and reopened the rc.60 WRITE-1 data-loss for that destination.
    const isDest = isDestinationEntry(e);
    // A case-only rename on a case-insensitive FS makes the source entry also
    // match the canonical destination. Keep that shared entry in the plan so
    // its self-references are rewritten before the physical rename.
    if (isDest && !isSource) continue;
    const { content, parsed } = await vault.readNote(e.absPath, e.mtimeMs);

    // Find every wikilink + embed whose target resolves to fromAbs, and plan a
    // rewrite for exactly the source span the parser admitted for each one.
    // L4-08 — the previous literal search replaced every occurrence outside
    // fenced code blocks, so matching text inside inline code, in a YAML
    // frontmatter value, or in a prose example the parser never admitted as a
    // link was rewritten too. Only admitted spans are rewritten now, and a
    // span that no longer holds its own link source refuses the whole rename
    // before a single byte is written.
    const candidates: AdmittedLinkCandidate[] = [
      ...parsed.wikilinks.map((l) => ({
        raw: l.raw,
        target: l.target,
        kind: "wikilink" as const,
        sourceStart: l.sourceStart,
        sourceEnd: l.sourceEnd
      })),
      ...parsed.embeds.map((l) => ({
        raw: l.raw,
        target: l.target,
        kind: "embed" as const,
        sourceStart: l.sourceStart,
        sourceEnd: l.sourceEnd
      }))
    ];
    // One resolution per distinct raw inner text (the raw determines the
    // target), then one admitted span per occurrence.
    const plannedByRaw = new Map<string, PlannedLinkRewrite>();
    const rewrites: LinkSpanRewrite[] = [];
    // B-01 — an occurrence that already carries the new raw text is not
    // rewritten, so no byte would prove that the parser reads the intended
    // target from it. The read-back check below must still see it.
    const unchangedIntents: UnchangedLinkIntent[] = [];
    for (const c of candidates) {
      let planned = plannedByRaw.get(c.raw);
      if (planned === undefined) {
        // L4-10 — resolve against the post-rename model. A rewrite that would
        // point at another note, and an untouched link that would start
        // pointing at the renamed note, both refuse the whole rename here —
        // before the first write.
        planned = planLinkTargetAfterRename(postRenameModel, c, e);
        plannedByRaw.set(c.raw, planned);
      }
      if (!planned.pointsAtRenamedNote) continue; // another note's link
      if (planned.raw === c.raw) {
        // The literal already carries the new raw text, so no byte changes —
        // but the read-back must still prove it. Equal raw text cuts at the
        // same separator as before, so only a trimmed edge can change the
        // target the parser reads from it, and then this link stops naming the
        // renamed note although the tool would report success.
        unchangedIntents.push({
          start: c.sourceStart ?? -1,
          end: c.sourceEnd ?? -1,
          kind: c.kind,
          raw: planned.raw,
          target: planned.target
        });
        continue;
      }
      const span = admittedLinkSpan(content, c, e.relPath);
      rewrites.push({
        start: span.start,
        end: span.end,
        replacement: `${c.kind === "embed" ? "![[" : "[["}${planned.raw}]]`,
        raw: planned.raw,
        target: planned.target,
        kind: c.kind
      });
    }

    if (rewrites.length === 0 && unchangedIntents.length === 0) continue;

    const { content: newContent, count } =
      rewrites.length === 0 ? { content, count: 0 } : spliceLinkSpanRewrites(content, rewrites, e.relPath);
    // B-01 — the bytes this rename would write must read back as the links the
    // plan intends, in this note's own context. Refuses here, before any write.
    assertRewrittenLinksReadBack(parsed, rewrites, unchangedIntents, newContent, e.relPath);

    if (rewrites.length === 0) continue;

    // v4.0.0-rc.8 (FA-01 re-sweep, forward direction) — a peer whose on-disk name is
    // not the canonical form the write path resolves (e.g. a leading-space ` Dest.md`)
    // would have its rewritten content read from ITS OWN bytes (readNote above goes
    // through absPath, which does not normalize) but WRITTEN into the trimmed name —
    // silently clobbering an unrelated note. The write path cannot address such a
    // name at all, so the rename refuses upfront, transactionally, before a single
    // byte is written; the user can rename the oddly-named file and retry. The
    // refusal fires only when this entry would actually have been written.
    if (e.relPath !== e.relPath.trim()) {
      throw new Error(
        `Refusing to rename — a backlink-bearing file is not addressable by the write path ` +
          `and its rewrite would land in a different file: ${e.relPath}`
      );
    }

    const proposal: RenameProposal = { path: e.relPath, rewrites: count, before: content, after: newContent };
    if (isSource) {
      // The source file's rewrite is held separately so we can write it last,
      // immediately before the filesystem move, keeping the disk in a maximally-recoverable
      // state if anything between writes fails.
      sourcePlan = proposal;
    } else {
      plan.push(proposal);
    }
    totalRewrites += count;
  }

  // A2-17 — every result this plan would write must fit the per-file byte cap BEFORE the first
  // write, in dry_run exactly as in apply. The cap used to be met only inside `writeNoteContent`,
  // i.e. after the move had already committed: the source was gone from its old path, the peer
  // that crossed the cap kept the old link, and the same call could not be repeated to finish the
  // job. The whole rename is refused here instead, while nothing has been written.
  for (const proposal of sourcePlan === null ? plan : [...plan, sourcePlan]) {
    const projectedBytes = Buffer.byteLength(proposal.after, "utf8");
    if (projectedBytes > vault.maxFileBytes) {
      throw new Error(
        `Refusing to rename — the rewritten ${proposal.path} would be ${projectedBytes} bytes, which exceeds ` +
          `limit ${vault.maxFileBytes}; nothing was written.`
      );
    }
  }

  if (!dryRun) {
    // v3.7.13 M1 — reordered to make the failure mode actually recoverable.
    //
    // Pre-3.7.13 order was:
    //   1. Rewrite backlink-bearing files (now pointing at the NEW name).
    //   2. Rewrite source file content at its OLD path.
    //   3. fs.rename source: OLD → NEW.
    // The CHANGELOG/comment claimed "failure leaves backlinks pointing at
    // still-present old name (safe, recoverable)" — but step 1 had ALREADY
    // rewritten those backlinks to the NEW name. A failure at step 3 left
    // backlinks pointing at a phantom NEW path that didn't exist on disk.
    //
    // Post-3.7.13 order:
    //   1. Rewrite source file content at its OLD path (self-references
    //      now use the NEW name, but the file lives at the OLD path).
    //   2. Commit source OLD → NEW through renameFile (the failure-prone step,
    //      runs FIRST so backlinks don't get touched on move failure).
    //   3. Rewrite backlink-bearing files (all targets now resolve — the
    //      destination already exists on disk thanks to step 2).
    //
    // Failure modes:
    //   • Step 1 fails before writeNote commits → no on-disk state changed.
    //   • Step 2 fails during guaranteed-precommit validation → the source
    //     snapshot is restored before rejecting. A post-syscall reporting
    //     failure can mean the move committed; it is deliberately not labelled
    //     safe-precommit and requires inspecting both paths before retrying.
    //   • Step 3 fails partway → some backlinks updated, others not. The
    //     destination file IS at the NEW path (step 2 succeeded), so the
    //     already-updated backlinks point at a real file. User re-runs;
    //     the plan only includes files that still contain old refs, so
    //     resumes cleanly. The per-file byte cap is no longer one of those
    //     causes: a plan whose result would cross it is refused before the
    //     first write (A2-17).
    //
    // Net: precommit validation is rollback-safe; postcommit failures retain
    // the established resumable ordering without claiming a full transaction.
    const committedBacklinks: NoteSnapshot[] = [];
    let sourceCommitted = false;
    let renamed = false;
    try {
      throwIfWriteAborted(options.signal);
      if (sourcePlan) {
        // L4-04 — the plan read this file once; an out-of-process edit since
        // then must not be overwritten by the snapshot-derived rewrite.
        await assertSnapshotStillCurrent(vault, sourcePlan.path, sourcePlan.before);
        await vault.writeNote(sourcePlan.path, sourcePlan.after, { overwrite: true });
        sourceCommitted = true;
        throwIfWriteAborted(options.signal);
      }
      // Filesystem move + cache invalidation. Most likely to fail (cross-fs
      // rename, race on destination, permission issue). Run FIRST so failure
      // here doesn't leave updated backlinks pointing at a phantom target.
      await vault.renameFile(fromRel, toRelNorm, {
        overwrite: args.overwrite,
        expectedDestination: renameDestination
      });
      renamed = true;
      throwIfWriteAborted(options.signal);
      // Backlink rewrites — destination already exists on disk, so even a
      // partial ordinary failure leaves the cluster in a consistent (if
      // half-renamed) state that's resumable by re-running the same call.
      // Request cancellation is stronger: every committed step rolls back.
      for (const p of plan) {
        throwIfWriteAborted(options.signal);
        // L4-04 — same external-edit rule as the source rewrite above.
        await assertSnapshotStillCurrent(vault, p.path, p.before);
        await vault.writeNote(p.path, p.after, { overwrite: true });
        committedBacklinks.push({ path: p.path, before: p.before, expectedSha256: publishedDigest(p.after) });
        throwIfWriteAborted(options.signal);
      }
    } catch (err) {
      if (!options.signal?.aborted) {
        if (isRenamePrecommitError(err) && sourcePlan && sourceCommitted) {
          const failures = await restoreNoteSnapshots(vault, [
            { path: sourcePlan.path, before: sourcePlan.before, expectedSha256: publishedDigest(sourcePlan.after) }
          ]);
          if (failures.length > 0) {
            throw new Error(
              `rename_note: rename failed before commit, but source rollback failed: ${failures.join("; ")}`,
              { cause: err }
            );
          }
        }
        if (renamed) {
          // G-01 — a refusal that lands after the move must not read as "nothing
          // happened": the rename itself is committed and durable, and only the
          // backlink rewrite was withheld. Before this, the raw refusal was
          // rethrown and the caller was told to re-run an operation whose source
          // no longer exists at the path it names.
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `rename_note: the rename ${fromRel} → ${toRelCheck} is committed, but a backlink update was refused: ${reason}`,
            { cause: err }
          );
        }
        throw err;
      }
      const failures = await restoreNoteSnapshots(vault, committedBacklinks);
      if (err instanceof Error && err.name === "RenamePartialCommitError") {
        failures.push(`${fromRel} → ${toRelCheck}: ${err.message}`);
      }
      let reverseReturned = false;
      if (renamed) {
        try {
          // NOT `overwrite: true`. A regular file at `fromRel` is a concurrent
          // occupant, not our vacated path — the guard below says exactly that,
          // but it only runs when this reverse FAILS. With overwrite the reverse
          // SUCCEEDS by destroying that occupant via rename(2): no snapshot, no
          // `.enquire-rollback` copy, and rollback still reports success. In the
          // intended case `fromRel` is vacant, so classification is `missing`
          // and the exclusive path ignores `overwrite` — behaviour unchanged.
          // With an occupant present this throws into the branch below, which is
          // already implemented and already tested (CL-A13).
          await vault.renameFile(toRelNorm, fromRel, { overwrite: false });
          reverseReturned = true;
        } catch (rollbackErr) {
          failures.push(
            `${toRelCheck} → ${fromRel}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`
          );
        }
      }
      // After A4, renameFile does not reject once the reverse move is durable,
      // so a thrown reverse means the kernel move did not return. A regular
      // file then sitting at `fromRel` is a concurrent occupant, not "our"
      // vacated path: source-snapshot restore must not overwrite it, and dest
      // restore must not treat it as proof the renamed note is safe. Vacant
      // reverse-fail still recreates via sourcePlan (A1 phase 4). Reverse
      // success still overwrites dest-at-source with original bytes.
      let reverseFailOccupant = false;
      let reverseFailNonFile = false;
      let reverseFailProbeFailure: string | null = null;
      if (renamed && !reverseReturned) {
        try {
          const occupantLeaf = await vault.lstatIfExistsPublic(fromRel);
          reverseFailOccupant = occupantLeaf?.isFile === true;
          reverseFailNonFile = occupantLeaf !== null && !occupantLeaf.isFile;
        } catch (probeError) {
          const probeCode = (probeError as { code?: string } | null)?.code;
          if (probeCode !== "ENOENT" && probeCode !== "ENOTDIR") {
            reverseFailProbeFailure = probeError instanceof Error ? probeError.message : String(probeError);
          }
        }
      }
      const reverseFailSourceUnsafe = reverseFailOccupant || reverseFailNonFile || reverseFailProbeFailure !== null;
      let sourceRestoreWithheld = false;
      let sourceSnapshotRestored = false;
      if (sourcePlan && sourceCommitted) {
        if (reverseFailSourceUnsafe) {
          sourceRestoreWithheld = true;
          const sourceBytes = Buffer.isBuffer(sourcePlan.before)
            ? sourcePlan.before
            : Buffer.from(sourcePlan.before, "utf8");
          let recoveryRel: string | null = null;
          let recoveryFailure: string | null = null;
          try {
            recoveryRel = await vault.writeRollbackRecoveryPublic(fromRel, sourceBytes);
          } catch (recoveryErr) {
            recoveryFailure = recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr);
          }
          const unsafeSourceReason = reverseFailOccupant
            ? `a regular file is present at ${fromRel}`
            : reverseFailNonFile
              ? `a non-regular filesystem entry is present at ${fromRel}`
              : `the source path could not be inspected (${reverseFailProbeFailure ?? "unknown probe failure"})`;
          if (recoveryRel !== null) {
            failures.push(
              `${fromRel}: pre-rename source bytes NOT restored — saved at ${recoveryRel} — ${unsafeSourceReason} ` +
                `after reverse rename did not return, so ${fromRel} may ` +
                `hold a concurrent occupant. The renamed note remains at ${toRelCheck}.`
            );
          } else {
            failures.push(
              `${fromRel}: pre-rename source bytes NOT restored and NOT recoverable — ${unsafeSourceReason} after ` +
                `reverse rename did not return, so overwriting it could ` +
                `destroy a concurrent occupant.` +
                (recoveryFailure !== null ? ` Recovery write failed: ${recoveryFailure}` : "")
            );
          }
        }
        if (!sourceRestoreWithheld) {
          // L4-04 — what this operation left at the source path: the rewritten
          // bytes while the note is still there (no move yet, or the reverse
          // move returned it), a vacated path when the move published and the
          // reverse did not return.
          const sourceRestoreFailures = await restoreNoteSnapshots(vault, [
            {
              path: sourcePlan.path,
              before: sourcePlan.before,
              expectedSha256: !renamed || reverseReturned ? publishedDigest(sourcePlan.after) : null
            }
          ]);
          sourceSnapshotRestored = sourceRestoreFailures.length === 0;
          failures.push(...sourceRestoreFailures);
        }
      }
      if (destinationBefore && renamed) {
        // Restoring the destination snapshot overwrites whatever now sits at
        // `toRelNorm`, which after a successful forward move is the SOURCE
        // note's content. A source with no self-reference is not snapshotted in
        // memory, so that write can destroy it permanently.
        //
        // Refuse dest restore when the source path is PROVEN to hold no
        // regular file — a non-file result, ENOENT, or ENOTDIR — or when a
        // regular file was already present after reverse rename did not return.
        // That occupant is not a returned source. An unresolved probe error
        // also leaves the question open, so rollback fails closed: destination
        // bytes go to append-only recovery instead of overwriting the only
        // observable copy of the renamed source.
        //
        // BOUNDED CLAIM, deliberately — read it as written, it is narrow.
        // A stat cannot establish content identity, so this does NOT prove the
        // destination holds the only copy: a third hardlink may exist. Nor is
        // the probe locked to the later write — `src/vault.ts` already documents
        // that rename validation "cannot eliminate an out-of-process check/use
        // or ABA race", and the same is true here: a concurrent actor can change
        // the source path between this probe and the restore below.
        //
        // The source-path symlink-to-destination follow is closed: this probe
        // uses `lstatIfExistsPublic`, so a planted symlink is not a regular file
        // and the restore is withheld. A regular-file occupant at `fromRel` after
        // reverse rename did not return is also not proof the renamed note is
        // safe, with or without a sourcePlan: dest restore is withheld on that
        // occupant. Source-snapshot restore is also withheld when the source
        // leaf is non-regular or cannot be inspected. Remaining concurrent
        // mutators are still a third hardlink or an ABA race between probe and
        // restore.
        //
        // What the branch buys is the property that was actually broken: the
        // renamed note's content is no longer overwritten on the strength of a
        // reverse rename that did not return it. Where withholding the restore
        // would cost the destination's pre-rename bytes, those bytes are saved
        // under `.enquire-rollback/` instead of discarded. If that recovery
        // write fails, dest restore is still withheld and the destination's
        // own bytes remain unrecoverable. Remaining concurrent mutators are
        // still a third hardlink or an ABA race between probe and restore.
        // Reverse success and vacant reverse-fail-plus-sourcePlan recreate
        // still restore dest. After A4, renameFile does not reject after a
        // durable reverse, so a thrown reverse is not a completed move that
        // later failed a receipt stat. Asking the filesystem covers vacant
        // recreate; treating a probe FAILURE as absence would not.
        let sourceAbsent = false;
        let probeFailure: string | null = null;
        try {
          const sourceLeaf = await vault.lstatIfExistsPublic(fromRel);
          sourceAbsent = sourceLeaf === null || !sourceLeaf.isFile;
        } catch (probeErr) {
          // ENOENT and ENOTDIR both PROVE no regular file is reachable at that
          // path: ENOTDIR means a parent component is not a directory, so the
          // leaf cannot exist. Every other errno (EACCES, EIO, ELOOP, …) leaves
          // the question open and must not be read as absence.
          const probeCode = (probeErr as { code?: string } | null)?.code;
          if (probeCode === "ENOENT" || probeCode === "ENOTDIR") sourceAbsent = true;
          else probeFailure = probeErr instanceof Error ? probeErr.message : String(probeErr);
        }
        const sourcePresenceUnknown = probeFailure !== null || reverseFailProbeFailure !== null;
        // A regular file observed only after a failed reverse is not evidence
        // that it contains the renamed source: it may have appeared between
        // the two probes. Permit destination restore only after this operation
        // positively returned the source (reverse move) or recreated it from
        // its own snapshot.
        const reverseFailedWithoutSourceRecovery = !reverseReturned && !sourceSnapshotRestored && !sourceAbsent;
        if (sourceAbsent || reverseFailSourceUnsafe || sourcePresenceUnknown || reverseFailedWithoutSourceRecovery) {
          const destBytes = Buffer.isBuffer(destinationBefore.before)
            ? destinationBefore.before
            : Buffer.from(destinationBefore.before, "utf8");
          let recoveryRel: string | null = null;
          let recoveryFailure: string | null = null;
          try {
            recoveryRel = await vault.writeRollbackRecoveryPublic(toRelCheck, destBytes);
          } catch (recoveryErr) {
            recoveryFailure = recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr);
          }
          if (recoveryRel !== null) {
            failures.push(
              reverseFailOccupant
                ? `${toRelCheck}: pre-rename destination bytes NOT restored — saved at ${recoveryRel} — a regular ` +
                    `file is present at ${fromRel} after reverse rename did not return, so that occupant is not ` +
                    `proof the renamed note is safe. The renamed note remains at ${toRelCheck}. The destination's ` +
                    `own pre-rename content is at ${recoveryRel}.`
                : sourcePresenceUnknown
                  ? `${toRelCheck}: pre-rename destination bytes NOT restored — saved at ${recoveryRel} — ` +
                    `could not confirm whether a regular file is present at ${fromRel}. Overwriting ${toRelCheck} ` +
                    `could destroy the only copy of the renamed note. The destination's own pre-rename content ` +
                    `is at ${recoveryRel}.`
                  : reverseFailedWithoutSourceRecovery
                    ? `${toRelCheck}: pre-rename destination bytes NOT restored — saved at ${recoveryRel} — the ` +
                      `reverse rename did not return and no source snapshot restore committed. A regular file now ` +
                      `present at ${fromRel} is not proof that it contains the renamed note. The renamed note remains ` +
                      `at ${toRelCheck}. The destination's own pre-rename content is at ${recoveryRel}.`
                    : `${toRelCheck}: pre-rename destination bytes NOT restored — saved at ${recoveryRel} — no regular ` +
                      `file is present at ${fromRel}, so ${toRelCheck} may hold the only copy of the renamed note. ` +
                      `Check ${toRelCheck}: if it holds the renamed content, moving it back to ${fromRel} by hand ` +
                      `recovers THAT note. The destination's own pre-rename content is at ${recoveryRel}.`
            );
          } else {
            failures.push(
              reverseFailOccupant
                ? `${toRelCheck}: pre-rename destination bytes NOT restored and NOT recoverable — a regular file is ` +
                    `present at ${fromRel} after reverse rename did not return, so that occupant is not proof the ` +
                    `renamed note is safe. Overwriting ${toRelCheck} could destroy the renamed note.` +
                    (recoveryFailure !== null ? ` Recovery write failed: ${recoveryFailure}` : "")
                : sourcePresenceUnknown
                  ? `${toRelCheck}: pre-rename destination bytes NOT restored and NOT recoverable — could not ` +
                    `confirm whether a regular file is present at ${fromRel}. Overwriting ${toRelCheck} could ` +
                    `destroy the only copy of the renamed note.` +
                    (recoveryFailure !== null ? ` Recovery write failed: ${recoveryFailure}` : "")
                  : reverseFailedWithoutSourceRecovery
                    ? `${toRelCheck}: pre-rename destination bytes NOT restored and NOT recoverable — the reverse ` +
                      `rename did not return and no source snapshot restore committed. A regular file now present ` +
                      `at ${fromRel} is not proof that it contains the renamed note; overwriting ${toRelCheck} ` +
                      `could destroy the only copy.` +
                      (recoveryFailure !== null ? ` Recovery write failed: ${recoveryFailure}` : "")
                    : `${toRelCheck}: pre-rename destination bytes NOT restored and NOT recoverable — no regular ` +
                      `file is present at ${fromRel}, so ${toRelCheck} may hold the only copy of that note's ` +
                      `content and overwriting it could destroy it. Check ${toRelCheck}: if it holds the ` +
                      `renamed content, moving it back to ${fromRel} by hand recovers THAT note only — the ` +
                      `destination's own pre-rename content is gone either way.` +
                      (recoveryFailure !== null ? ` Recovery write failed: ${recoveryFailure}` : "")
            );
          }
        } else {
          // L4-04 — after a returned reverse the destination is the path this
          // operation vacated; when the source was recreated from its snapshot
          // instead, the destination still holds the rewritten source bytes.
          // Restoring the destination's own bytes over anything else would
          // destroy an edit this operation did not make.
          const destinationSnapshot: NoteSnapshot = {
            ...destinationBefore,
            expectedSha256: reverseReturned ? null : sourcePlan ? publishedDigest(sourcePlan.after) : undefined
          };
          failures.push(...(await restoreNoteSnapshots(vault, [destinationSnapshot])));
        }
      }
      throwCancelledAfterRollback("rename_note", options.signal, failures);
    }
  }

  // Combine plans for the response so the caller sees the full picture.
  const allPlans = sourcePlan ? [...plan, sourcePlan] : plan;

  // Strip `before`/`after` from the response — the caller doesn't need the
  // full file contents back, just the per-file count. We kept them for the
  // pre-write loop; the response trims them. The source-file entry uses its
  // POST-rename path so the caller sees where the rewrite ended up.
  const trimmedPlan = allPlans.map((p) => ({
    path: p === sourcePlan ? toRelCheck : p.path,
    rewrites: p.rewrites,
    before: "",
    after: ""
  }));

  return {
    from: fromRel,
    to: toRelCheck,
    dry_run: dryRun,
    files_updated: trimmedPlan,
    total_links_rewritten: totalRewrites
  };
}

// ─── obsidian_archive_note (v1.11 thin convenience wrapper around rename) ────
// Common workflow: move a note to a vault Archive folder, preserving every
// `[[wikilink]]` / `![[embed]]` that pointed at it. Just calls renameNote
// under the hood with a computed `to` path. Defaults the archive folder to
// `Archive/` but accepts override.

/**
 * Arguments for {@link archiveNote}.
 *
 * Thin wrapper around rename — moves a note into the archive folder while
 * preserving every wikilink and embed that points at it.
 */
export interface ArchiveNoteArgs {
  /** Vault-relative path of the note to archive (with or without `.md`). */
  path: string;
  /** Archive folder. Defaults to `Archive/`. Trailing slash optional. */
  archive_folder?: string;
  /** Preview the rewrite plan without writing. Default false. */
  dry_run?: boolean;
  /** Allow overwriting an existing file at the archive destination. Default false. */
  overwrite?: boolean;
}

/**
 * Arguments for {@link frontmatterSet}.
 *
 * Setting a key to `null` *deletes* it (not the same as setting to YAML
 * `null`). This is a deliberate convenience choice — agents typically don't
 * need to write literal YAML `null`, but they often need to remove a key.
 */
export interface FrontmatterSetArgs {
  /** Vault-relative path of the target note. */
  path?: string;
  /** Title (basename without `.md`) of the target note. */
  title?: string;
  /** Keys to set. Setting a key to `null` deletes it. */
  set: Record<string, unknown>;
  /** Preview the diff without writing. Default false. */
  dry_run?: boolean;
}

/**
 * Atomic YAML frontmatter mutation — set, update, or delete keys, rebuilt over the note's own block
 * (js-yaml@5).
 *
 * Replaces the error-prone "find/replace YAML text" pattern. Parses the
 * frontmatter, applies the diff, and re-serializes ONLY the keys the diff changes (so date-like
 * strings, multi-line values, pipe-containing strings, etc. stay correct), while every key the diff
 * does not change keeps the lines the author wrote.
 * Reports per-key change markers in `changed_keys`: `"+key"` for added,
 * `"~key"` for updated, `"-key"` for deleted. No-op writes (every value
 * already matches) are skipped — the response still reports the empty diff.
 * A request whose value parses equal to the block's own is not a no-op when
 * the block's bytes may spell another number than the one the request carries
 * (A1-35: `id: 9007199254740993` loads as 9007199254740992).
 * WRITE TOOL — only registered with `--enable-write`.
 *
 * A1-01 / GLM-01 / M4-NEW-01 — an untouched key keeps its own lines: an integer beyond 2^53 keeps its
 * digits, a numeric scalar keeps its spelling, and YAML anchors and aliases keep the link between
 * them. L4-07 — a comment that belongs to an untouched key is preserved with it, whatever its
 * position; around a key the edit changes, a comment that leads it stays above it, a comment on its
 * own line stays on that line (FM-02), a comment that trails it stays below it, and a comment whose
 * key the edit deletes moves to the block footer. When the block cannot be rebuilt verifiably — a
 * comment sits inside a key the edit changes, a key the edit changes or deletes has no key line the
 * rebuild can resolve (FM-01, D-73), a neighbouring comment would come back attached to another key,
 * or the rebuild its own re-read would change — the edit is REFUSED and nothing is written.
 *
 * DI-01 / DI-05 — the document this tool is about to write must read back as
 * the body it read and the frontmatter it reports. A body that opens a
 * frontmatter block of its own would otherwise become frontmatter on the next
 * read (deleting the last key writes the document without delimiters), so the
 * NEXT ordinary edit would replace text the author wrote; a value whose
 * trailing newlines the canonical dump's trim removes would silently lose
 * them. Both are refused before anything is written.
 *
 * @param vault - The vault. Must allow writes.
 * @param args - {@link FrontmatterSetArgs}. `set` must be non-empty.
 * @returns `{ path, changed_keys, before, after, dry_run }` — `before`
 *   and `after` are the full frontmatter maps so the caller can diff.
 * @throws {Error} If `set` is empty, vault is read-only, target can't
 *   be resolved, the requested `path` names a file that is not a Markdown
 *   note (a write would then address `<path>.md` instead of the file that
 *   was read, so it is refused), the resolved path is not canonical — a
 *   name with leading or trailing whitespace is not the path of the file
 *   that was read, and writing it would land on a different file, so it is
 *   refused — the note's frontmatter block is never closed (the rest of
 *   the file would be replaced by the new block, so the edit is refused) —
 *   the block cannot be rebuilt without losing text the author wrote (A1-01 / GLM-01 / M4-NEW-01,
 *   L4-07, FM-01…FM-04 — nothing is written), or a key would be created in a spelling a later call
 *   cannot resolve (A1-36 — nothing is written) — the rewritten note would not read back as the body
 *   and the frontmatter this operation reports (DI-01 / DI-05 — nothing is
 *   written) — or the note changed on disk after this operation read it, or is
 *   no longer valid UTF-8: the whole document is rewritten from the content
 *   read once, so nothing is written and the caller must re-run (L4-04).
 * @example
 * ```ts
 * // Mark a draft as published, set a date, delete a stale key
 * await frontmatterSet(vault, {
 *   path: "Posts/Article.md",
 *   set: {
 *     status: "published",
 *     published_at: "2026-05-15",
 *     draft_notes: null  // deletes the key
 *   }
 * });
 * ```
 */
export async function frontmatterSet(
  vault: Vault,
  args: FrontmatterSetArgs
): Promise<{
  path: string;
  changed_keys: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  dry_run: boolean;
}> {
  await vault.ensureExists();
  if (!args.set || Object.keys(args.set).length === 0) {
    throw new Error("frontmatter_set: `set` must be a non-empty object");
  }
  // v3.7.16 P2-13 — write-side resolution refuses to silently mutate
  // when the title matches multiple notes.
  // v4.0.0 (audit № 1, finding 1) — and resolves ONLY the canonical
  // Markdown path: the file read below is exactly the file written at the
  // end of this function, because `vault.writeNote` appends `.md` to any
  // name that does not already end in `.md`.
  const target = await resolveTarget(vault, args, {
    strictOnAmbiguousTitle: true,
    requireMarkdownTarget: true
  });
  const note = await vault.readNote(target.absPath, target.mtimeMs);
  // v3.10.0-rc.61 (WRITE-2) + v3.10.0-rc.64 (round-3 audit, non-mapping sibling) + v4.0.0
  // (audit № 1, finding 6) — guard the EXISTING frontmatter against three write-back
  // data-loss shapes. Each leaves raw text that `stringifyFrontmatter(note.parsed.body, after)`
  // would REPLACE, and none of them is visible in the response:
  //   (a) MALFORMED YAML (e.g. tab-indented) — parseNote swallowed the parse error and fell
  //       back to a whole-file body; re-parsing the raw content THROWS. (rc.61)
  //   (b) valid-YAML NON-MAPPING — a bare scalar (`---\nhello\n---`) or sequence
  //       (`---\n- a\n---`); parseFrontmatter SUCCEEDS but coerces `data` to `{}` and sets
  //       `coerced` (it would otherwise be spread char-indexed). (rc.64 — the sibling the
  //       rc.61 throws-only guard missed.)
  //   (c) an UNTERMINATED block — the note opens with `---` and never closes it, so
  //       parseFrontmatter keeps gray-matter parity: the rest of the file becomes the YAML
  //       block and `body` comes back EMPTY. With a COMMENT-ONLY rest (`---\n# Title\n## Section\n`)
  //       nothing throws and `coerced` stays `false`, so neither (a) nor (b) fires and the edit
  //       would rewrite the file as a bare block, dropping every line after the opening
  //       delimiter. A rest that is malformed or valid non-mapping YAML would trip (a) or (b)
  //       on its own — this guard runs FIRST, so the refusal is still the unterminated one.
  //       (v4.0.0)
  // Refuse fail-closed in ALL THREE cases. (A note with NO frontmatter parses cleanly,
  // `coerced` is false and no block is open → adding frontmatter stays allowed — the
  // legitimate add path.)
  if (hasUnterminatedFrontmatterBlock(note.content)) {
    throw new Error(
      `frontmatter_set: refusing to edit ${target.relPath} — its frontmatter block is never closed ` +
        `(the file opens with "---" and has no closing "---" line), so the rest of the file would be ` +
        `replaced by a new block. Add the closing delimiter by hand first, then retry.`
    );
  }
  let existingFm: ReturnType<typeof parseFrontmatter>;
  try {
    existingFm = parseFrontmatter(note.content);
  } catch {
    throw new Error(
      `frontmatter_set: refusing to edit ${target.relPath} — its existing frontmatter is not valid YAML ` +
        `(e.g. a tab used for indentation, which YAML forbids). Fix the frontmatter by hand first, then retry.`
    );
  }
  if (existingFm.coerced) {
    throw new Error(
      `frontmatter_set: refusing to edit ${target.relPath} — its existing frontmatter is not a YAML mapping ` +
        `(it's a bare scalar or sequence). Editing it would replace and destroy that block. Fix the frontmatter by hand first, then retry.`
    );
  }
  // v3.11.0-rc.13 (rc.12-audit AUD-05) — null-prototype maps + `Object.hasOwn` + a
  // `defineProperty` write, so a LITERAL `__proto__` (or `constructor`) frontmatter key
  // round-trips as a real own data property instead of hitting the inherited setter
  // (which silently dropped it + mis-reported it as `~` via prototype-chain `in`). The
  // serializer already preserves such keys (rc.61 FM-PROTO); this aligns the producer.
  const before: Record<string, unknown> = Object.assign(Object.create(null), note.parsed.frontmatter);
  const after: Record<string, unknown> = Object.assign(Object.create(null), before);
  const changed: string[] = [];
  // A1-35 — a request can parse equal to the block's own value while the author's bytes spell another
  // number (`id: 9007199254740993` loads as 9007199254740992). Those keys are changes, not no-ops.
  const explicitKeys = new Set(Object.keys(args.set));
  const ambiguous = new Set(explicitKeysNeedingRewrite(note.content, args.set));
  for (const [k, v] of Object.entries(args.set)) {
    if (v === null) {
      if (Object.hasOwn(after, k)) {
        delete after[k];
        changed.push(`-${k}`);
      }
    } else {
      const prev = Object.hasOwn(after, k) ? after[k] : undefined;
      if (JSON.stringify(prev) !== JSON.stringify(v) || ambiguous.has(k)) {
        Object.defineProperty(after, k, { value: v, writable: true, enumerable: true, configurable: true });
        changed.push(`${Object.hasOwn(before, k) ? "~" : "+"}${k}`);
      }
    }
  }
  if (changed.length === 0 || args.dry_run === true) {
    return { path: target.relPath, changed_keys: changed, before, after, dry_run: args.dry_run === true };
  }
  // A1-01 / GLM-01 / M4-NEW-01 — the block is rebuilt from the bytes the author wrote: every key this
  // edit does not change keeps its own lines (anchors, aliases, numeric spelling, comments), and only
  // the keys the edit changes are re-serialized. The rebuild THROWS when that preservation is
  // impossible or cannot be verified, so that refusal writes nothing. The requested keys go with it, so
  // an explicitly requested key whose own bytes may spell another number is re-serialized (A1-35).
  let newDoc = stringifyFrontmatterPreservingUntouchedKeys(note.content, note.parsed.body, after, explicitKeys);
  // v3.10.0-rc.48 (roundtrip-serialization-fidelity) — `stringifyFrontmatter` always
  // appends a trailing "\n" to the body (the behavior ported from gray-matter). The parser's `.body`
  // faithfully preserves the original body's trailing-newline state, so if the body had NO
  // trailing newline, dropping the one stringify added keeps a frontmatter-only
  // edit byte-faithful to the rest of the file (it must only touch the YAML).
  //
  // M4-23 / A1-04 — only a newline the rebuilt document's OWN BODY carries may be dropped. A
  // rebuild over a block the note already opens keeps everything from the closing delimiter
  // onwards verbatim, so with an empty body the document's last byte is the delimiter line's own
  // terminator: dropping it left `---` with no line break at all for LF — the next append with an
  // empty separator then glued its text onto the delimiter line, so the block stopped closing the
  // frontmatter — and left a bare CR for CRLF, which this parser still reads as a line break, so
  // the file kept its keys and lost the terminator it was written with. What the rebuilt document
  // parses to as its body tells the two apart — the canonical serializer's added newline is
  // inside that body, the delimiter's own terminator is not.
  let rebuiltBody: string | null = null;
  try {
    rebuiltBody = parseFrontmatter(newDoc).content;
  } catch {
    // An unparseable rewrite is refused by the read-back below, with its own message.
  }
  if (rebuiltBody !== null && !note.parsed.body.endsWith("\n") && rebuiltBody.endsWith("\n")) {
    newDoc = newDoc.slice(0, -1);
  }
  // DI-01 / DI-05 — the rewritten document must read back as the body this operation read and the
  // frontmatter it reports. A body that opens a frontmatter block of its own would otherwise become
  // frontmatter on the next read (deleting the last key writes the document without delimiters), so
  // the NEXT ordinary edit would replace text the author wrote; a value whose trailing newlines the
  // canonical dump's trim removes would silently lose them. Both are refused here, before anything
  // is written, so the note stays byte-identical.
  let reread: ReturnType<typeof parseFrontmatter>;
  try {
    reread = parseFrontmatter(newDoc);
  } catch {
    throw new Error(`frontmatter_set: refusing to edit ${target.relPath} — the rewritten note is not valid YAML.`);
  }
  const sameBody = reread.content === note.parsed.body;
  const sameData = JSON.stringify(reread.data) === JSON.stringify(after);
  if (reread.coerced || !sameBody || !sameData) {
    throw new Error(
      `frontmatter_set: refusing to edit ${target.relPath} — the rewritten note would read back differently ` +
        `(its body or its frontmatter would not survive the next read), so nothing is written.`
    );
  }
  // L4-04 (cycle 4, G-03) — this tool replaces the whole document from content
  // it read once above. An out-of-process edit since then must not be discarded
  // by that rewrite; the refusal writes nothing, so no rollback is needed.
  await assertSnapshotStillCurrent(vault, target.relPath, note.content);
  await vault.writeNote(target.relPath, newDoc, { overwrite: true });
  return { path: target.relPath, changed_keys: changed, before, after, dry_run: false };
}

/**
 * Move a note into the archive folder, preserving every backlink.
 *
 * Thin convenience wrapper around {@link renameNote}: computes the
 * destination path (`<archive_folder>/<basename>`, flattened — no source
 * folder is preserved), then delegates. Leading folders of the source are
 * stripped so `Inbox/Foo.md` archives to `Archive/Foo.md`, not
 * `Archive/Inbox/Foo.md`.
 *
 * @param vault - The vault. Must allow writes.
 * @param args - {@link ArchiveNoteArgs}. `path` is required.
 * @param options - Optional MCP cancellation signal forwarded to the
 *   rollback-capable rename operation.
 * @returns The same shape as {@link renameNote}.
 * @throws {Error} If `path` is missing, the vault is read-only, or
 *   rename fails (e.g., destination exists without `overwrite`).
 * @example
 * ```ts
 * await archiveNote(vault, {
 *   path: "Inbox/old-idea.md",
 *   archive_folder: "Archive/2026"
 * });
 * ```
 */
export async function archiveNote(
  vault: Vault,
  args: ArchiveNoteArgs,
  options: WriteOperationOptions = {}
): Promise<RenameNoteResult> {
  await vault.ensureExists();
  if (!args.path) throw new Error("archive_note: `path` is required");
  const folder = stripTrailingSlashes(args.archive_folder ?? "Archive");
  // Strip leading folders from the source so the basename lands cleanly in
  // the archive — e.g. `Inbox/Foo.md` → `Archive/Foo.md`, not
  // `Archive/Inbox/Foo.md`. Preserves the user's `.md` extension or appends
  // it if missing (renameNote handles that anyway).
  const basename = path.basename(args.path);
  const renameArgs: { from: string; to: string; dry_run?: boolean; overwrite?: boolean } = {
    from: args.path,
    to: `${folder}/${basename}`
  };
  if (args.dry_run !== undefined) renameArgs.dry_run = args.dry_run;
  if (args.overwrite !== undefined) renameArgs.overwrite = args.overwrite;
  return renameNote(vault, renameArgs, options);
}

// ─── obsidian_replace_in_notes (v1.9 bulk find/replace) ─────────────────────
// Code-fence-aware bulk string replacement across the vault. Reuses the same
// fence-tracking line walker as rename_note's wikilink rewriter so example
// snippets and code documentation stay verbatim. Read-only by design unless
// dry_run is false; returns per-file counts so the agent can verify before
// committing. WRITE TOOL — only registered when --enable-write is passed.

/**
 * Arguments for {@link replaceInNotes}.
 *
 * Literal substring find/replace — no regex, no globs. The agent is
 * responsible for picking unambiguous needles. `search === replace` is
 * rejected as a no-op.
 */
export interface ReplaceInNotesArgs {
  /** Literal substring to find. Empty string is rejected. */
  search: string;
  /** Replacement text. May be empty (= delete every occurrence). */
  replace: string;
  /** Restrict to a subfolder (vault-relative). Default: whole vault. */
  folder?: string;
  /** Preview the rewrite plan without touching disk. Default false. */
  dry_run?: boolean;
  /** Case-sensitive match (default true). False = case-insensitive substring. */
  case_sensitive?: boolean;
}

/**
 * Per-file count emitted by {@link replaceInNotes}.
 */
export interface ReplaceInNotesFileResult {
  /** Vault-relative path. */
  path: string;
  /** Number of literal replacements applied in this file. */
  occurrences: number;
}

/**
 * Envelope returned by {@link replaceInNotes}.
 *
 * `partial: true` signals that some writes failed mid-apply — check `errors`
 * for the per-file reasons. Always false on dry-run.
 */
export interface ReplaceInNotesResult {
  search: string;
  replace: string;
  case_sensitive: boolean;
  dry_run: boolean;
  scope: string;
  files_scanned: number;
  files_updated: ReplaceInNotesFileResult[];
  total_replacements: number;
  /** v2.0.0-beta.2 P1: when true, an ordinary per-file apply failed.
   *  `files_updated` only contains files that DID write successfully. Files
   *  in `errors` (if present) failed mid-write — caller should retry just
   *  those and verify state. MCP request cancellation instead rolls every
   *  committed file back and rejects. Always false on dry_run. */
  partial: boolean;
  /** v2.0.0-beta.2 P1: per-file write errors collected during apply. Only
   *  populated when the apply phase encountered errors (so happy-path
   *  responses stay narrow). */
  errors?: Array<{ path: string; message: string }>;
}

/**
 * Bulk literal-substring find/replace across the vault, code-fence aware.
 *
 * Walks every note (optionally scoped to `folder`), replaces every
 * occurrence of `search` with `replace` outside fenced code blocks (` ``` `
 * and `~~~`), and writes results. The fence-awareness is critical — bulk
 * find/replace that touches example snippets in documentation has been a
 * historical foot-gun. Per-file write errors are collected (not thrown) so
 * a single bad write doesn't lose the rest of the apply; check `partial`
 * and `errors` in the response. WRITE TOOL — only registered with
 * `--enable-write`.
 *
 * @param vault - The vault. Must allow writes (for non-dry-run apply).
 * @param args - {@link ReplaceInNotesArgs}. `search` must be non-empty
 *   and not equal to `replace`.
 * @param options - Optional MCP cancellation signal. Cancellation restores
 *   every file committed by this invocation before the promise rejects.
 * @returns A {@link ReplaceInNotesResult} with per-file counts, totals,
 *   and partial-write observability.
 * @throws {Error} On invalid args (empty `search`, `search === replace`),
 *   privacy-excluded folder, or a systemic write failure (read-only vault).
 * @example
 * ```ts
 * // Preview a typo fix
 * const preview = await replaceInNotes(vault, {
 *   search: "embedings",
 *   replace: "embeddings",
 *   dry_run: true,
 *   case_sensitive: false
 * });
 * console.log(`Would update ${preview.files_updated.length} files`);
 *
 * // Apply
 * await replaceInNotes(vault, {
 *   search: "embedings",
 *   replace: "embeddings",
 *   case_sensitive: false
 * });
 * ```
 */
export async function replaceInNotes(
  vault: Vault,
  args: ReplaceInNotesArgs,
  options: WriteOperationOptions = {}
): Promise<ReplaceInNotesResult> {
  await vault.ensureExists();
  const dryRun = args.dry_run === true;
  const caseSensitive = args.case_sensitive !== false;
  if (!args.search) {
    throw new Error("replace_in_notes: `search` must be a non-empty string");
  }
  if (args.search === args.replace) {
    throw new Error("replace_in_notes: `search` and `replace` are identical — no-op refused");
  }
  // v2.0.0-beta.2 P2 fix: reject early if `args.folder` itself is excluded.
  // Pre-fix, listMarkdown(excludedFolder) returned [] and the response said
  // "scope: 02_Personal/, files_scanned: 0" — confirming the folder name
  // existed in the user's vault layout. Now we refuse, returning a clean
  // error that doesn't reveal whether the folder is real-but-empty,
  // real-but-excluded, or nonexistent.
  // Test both `<folder>` (folder itself excluded) and `<folder>/_probe.md`
  // (a representative path inside) — the user's glob may use `**` which
  // matches subpaths but not the bare folder name.
  if (args.folder) {
    const folderTrim = stripTrailingSlashes(args.folder);
    if (vault.isExcluded(folderTrim) || vault.isExcluded(`${folderTrim}/_probe.md`)) {
      throw new Error(`replace_in_notes: folder is excluded by privacy filter: ${args.folder}`);
    }
  }

  const entries = await vault.listMarkdown(args.folder);
  // v3.11.0-rc.18 (rc.17 external audit, Codex RESOURCE-DOS-replace-in-notes-expansion):
  // refuse an over-limit projected rewrite per note BEFORE planning it — in BOTH apply and
  // dry_run (which previously never reached `writeNote`'s cap and reported a phantom success
  // for a 5 KB note projecting to tens of MB). The O(n) `replaceLineOnce` builder already
  // removed the CPU blow-up; this bounds the in-memory `plan`. Only the original
  // content is retained; apply recomputes the rewrite, so rollback is possible
  // without holding both whole-vault versions in memory.
  //
  // v4.0.0 (external audit № 1, finding 8) — the cap is now enforced BEFORE the
  // rewritten note is materialized at all: `replaceStringOutsideCodeFencesBounded`
  // projects the UTF-8 size while walking the same match sequence and returns
  // without building the result once the projection passes `vault.maxFileBytes`.
  // The pre-fix order — build the whole rewritten note, then measure it — spent
  // the memory the cap exists to prevent, in `dry_run` exactly as in apply mode.
  const plan: Array<{ path: string; before: string; count: number }> = [];
  const oversized: Array<{ path: string; message: string }> = [];
  let total = 0;
  for (const e of entries) {
    throwIfWriteAborted(options.signal);
    const { content } = await vault.readNote(e.absPath, e.mtimeMs);
    const bounded = replaceStringOutsideCodeFencesBounded(
      content,
      args.search,
      args.replace,
      caseSensitive,
      vault.maxFileBytes
    );
    // v4.0.0 (post-review adjudication) — this refusal now precedes the
    // zero-match skip. An over-limit bounded result stops at the crossing line,
    // so its `count` cannot prove that the FULL match count is zero; the pre-fix
    // order skipped a zero-match note before measuring it, so a note whose
    // decoded content alone projects past the cap was never reported. That is
    // reachable only through invalid UTF-8, because `readNote` refuses a raw
    // file over the cap. The direction is fail-closed: one extra `errors` entry
    // for a file nothing would have written, never a missing refusal.
    if (bounded.overLimit) {
      const { projectedBytes } = bounded;
      oversized.push({
        path: e.relPath,
        message: `Refusing to rewrite — projected ${projectedBytes} bytes exceeds limit ${vault.maxFileBytes}`
      });
      continue;
    }
    const count = bounded.count;
    if (count === 0) continue;
    // v4.0.0-rc.8 (FA-01 re-sweep, forward direction) — same guard as the rename
    // path: the plan read this file's own bytes through absPath (no
    // normalization), but writeNote trims the path it is given, so a
    // non-canonical name (e.g. a leading space) would land the rewritten
    // content in a DIFFERENT file. The batch is per-file by contract, so this
    // one file is refused into `errors` and the rest of the batch proceeds.
    if (e.relPath !== e.relPath.trim()) {
      oversized.push({
        path: e.relPath,
        message: `Refusing to rewrite — path is not addressable by the write path and the rewrite would land in a different file`
      });
      continue;
    }
    // Retain the original rather than both versions: apply recomputes the
    // deterministic rewrite, while cancellation can restore committed files
    // without doubling the whole-vault plan's retained content.
    plan.push({ path: e.relPath, before: content, count });
    total += count;
  }

  // v2.0.0-beta.2 P1 fix: per-file error collection on apply. Pre-fix, a
  // throw on file 5 of 20 would lose the response — files 1-4 silently
  // committed, agent had no way to discover which. Now we continue past
  // failures, collect errors, and return both `files_updated` (committed)
  // and `errors` (uncommitted) with `partial: true` flag.
  //
  // Systemic-error fast-path: if the vault is read-only OR the first write
  // fails synchronously (e.g. all paths excluded by --read-paths), throw
  // immediately rather than returning a "partial: true" with N errors —
  // that's a config problem, not a per-file failure.
  const updated: ReplaceInNotesFileResult[] = [];
  const errors: Array<{ path: string; message: string }> = [...oversized]; // over-limit refusals surface in both modes
  const committed: NoteSnapshot[] = [];
  if (!dryRun) {
    if (!vault.writeEnabled) {
      throw new Error("Vault is read-only — start the server with --enable-write to allow note creation");
    }
    for (const p of plan) {
      try {
        throwIfWriteAborted(options.signal);
        // v4.0.0 (audit № 1, finding 8) — the bounded rewriter is used here
        // too: the plan already refused an over-limit projection, so this
        // branch is unreachable for the same deterministic input, and it is
        // kept as defense-in-depth against a plan/apply divergence.
        const bounded = replaceStringOutsideCodeFencesBounded(
          p.before,
          args.search,
          args.replace,
          caseSensitive,
          vault.maxFileBytes
        );
        if (bounded.overLimit) {
          const { projectedBytes } = bounded;
          errors.push({
            path: p.path,
            message: `Refusing to rewrite — projected ${projectedBytes} bytes exceeds limit ${vault.maxFileBytes}`
          });
          continue;
        }
        // L4-04 — the plan read this file once; an out-of-process edit since
        // then must not be overwritten by the snapshot-derived rewrite. The
        // batch is per-file by contract, so the refusal lands in `errors`.
        await assertSnapshotStillCurrent(vault, p.path, p.before);
        await vault.writeNote(p.path, bounded.content, { overwrite: true });
        committed.push({ path: p.path, before: p.before, expectedSha256: publishedDigest(bounded.content) });
        throwIfWriteAborted(options.signal);
        updated.push({ path: p.path, occurrences: p.count });
      } catch (err) {
        if (options.signal?.aborted) {
          const failures = await restoreNoteSnapshots(vault, committed);
          throwCancelledAfterRollback("replace_in_notes", options.signal, failures);
        }
        errors.push({ path: p.path, message: err instanceof Error ? err.message : String(err) });
      }
    }
  } else {
    for (const p of plan) updated.push({ path: p.path, occurrences: p.count });
  }

  if (options.signal?.aborted && !dryRun) {
    const failures = await restoreNoteSnapshots(vault, committed);
    throwCancelledAfterRollback("replace_in_notes", options.signal, failures);
  }
  throwIfWriteAborted(options.signal);
  const result: ReplaceInNotesResult = {
    search: args.search,
    replace: args.replace,
    case_sensitive: caseSensitive,
    dry_run: dryRun,
    scope: args.folder ?? "(whole vault)",
    files_scanned: entries.length,
    files_updated: updated,
    total_replacements: total,
    partial: errors.length > 0
  };
  if (errors.length > 0) result.errors = errors;
  return result;
}

/**
 * Rewrite a single wikilink's raw inner text after the target file has
 * been renamed.
 *
 * Preserves the suffix (`|alias`, `#section`, `^block`) and respects the
 * user's chosen path-qualification convention — if the original link was
 * bare-basename (`[[Foo]]`), the rewrite stays bare; if it was path-
 * qualified (`[[Folder/Foo]]`), the rewrite uses the new directory.
 *
 * @internal
 * @param raw - Raw inner-bracket text from the parser
 *   (e.g. `"Foo|alias"`, `"Folder/Foo#section"`).
 * @param oldTarget - The resolved target string the parser extracted
 *   (used to detect path-qualification).
 * @param newBasename - New `.md`-stripped basename.
 * @param newDir - New directory (vault-relative, `.`/empty for vault root).
 * @returns The rewritten inner-bracket text.
 * @example
 * ```ts
 * rewriteRawTarget("Foo|alias", "Foo", "Bar", ".");
 * // → "Bar|alias"
 * rewriteRawTarget("Old/Foo#sec", "Old/Foo", "Bar", "New");
 * // → "New/Bar#sec"
 * ```
 */
export function rewriteRawTarget(raw: string, oldTarget: string, newBasename: string, newDir: string): string {
  const newTargetBare = rewrittenLinkTarget(oldTarget, newBasename, newDir);

  // The raw text is `<target><suffix>` where suffix starts with the first of
  // |, #, or ^. Find the boundary.
  const pipeIdx = raw.indexOf("|");
  const hashIdx = raw.indexOf("#");
  const blockIdx = raw.indexOf("^");
  const idxs = [pipeIdx, hashIdx, blockIdx].filter((i) => i !== -1);
  const suffixStart = idxs.length === 0 ? raw.length : Math.min(...idxs);
  const suffix = raw.slice(suffixStart);
  return `${newTargetBare}${suffix}`;
}

/**
 * The target text (no `|alias` / `#section` / `^block` suffix) a rename produces
 * for `oldTarget`, respecting the link's own path-qualification convention.
 *
 * L4-10 — the post-rename resolution check needs exactly this text, so the
 * rewrite and the check cannot drift apart.
 *
 * @internal
 * @param oldTarget - The resolved target string the parser extracted.
 * @param newBasename - New `.md`-stripped basename.
 * @param newDir - New directory (vault-relative, `.`/empty for vault root).
 * @returns The rewritten target text.
 */
function rewrittenLinkTarget(oldTarget: string, newBasename: string, newDir: string): string {
  const wasPathQualified = oldTarget.includes("/");
  return wasPathQualified ? (newDir === "." || newDir === "" ? newBasename : `${newDir}/${newBasename}`) : newBasename;
}

/**
 * The vault as it will be AFTER a rename, for link resolution before any write.
 *
 * @internal
 */
interface PostRenameModel {
  /** Inventory the planner read (pre-rename). */
  readonly before: FileEntry[];
  /** Inventory after the move: the source at its new path, a replaced destination gone. */
  readonly after: FileEntry[];
  /** The moved source as it will be listed after the move. */
  readonly source: FileEntry;
  /** Absolute path of the pre-rename source. */
  readonly fromAbs: string;
  /** Whether an entry is the destination the move replaces. */
  readonly isDestination: (entry: FileEntry) => boolean;
  /** New `.md`-stripped basename. */
  readonly newBasename: string;
  /** New vault-relative directory. */
  readonly newDir: string;
  /** Every `/`-aligned relPath tail of `after`, with ALL entries that carry it. */
  readonly suffixes: Map<string, FileEntry[]>;
}

/**
 * Build the post-rename inventory and its multiplicity-aware suffix index.
 *
 * The suffix index mirrors `indexFor`'s `bySuffix` keys (foldKey tails at
 * segment index ≥ 1) but keeps EVERY entry, because the post-rename check must
 * know when a suffix match is order-dependent instead of inheriting one
 * arbitrary first-wins entry.
 *
 * @internal
 */
function buildPostRenameModel(
  entries: FileEntry[],
  opts: {
    fromAbs: string;
    toAbs: string;
    canonicalToRel: string;
    newBasename: string;
    newDir: string;
    isDestination: (entry: FileEntry) => boolean;
  }
): PostRenameModel {
  const sourceBefore = entries.find((entry) => entry.absPath === opts.fromAbs);
  const source: FileEntry = {
    absPath: opts.toAbs,
    relPath: opts.canonicalToRel,
    basename: path.basename(opts.canonicalToRel),
    mtimeMs: sourceBefore?.mtimeMs ?? 0
  };
  const after: FileEntry[] = [];
  for (const entry of entries) {
    if (entry.absPath === opts.fromAbs) {
      after.push(source);
      continue;
    }
    if (opts.isDestination(entry)) continue;
    after.push(entry);
  }
  const suffixes = new Map<string, FileEntry[]>();
  for (const entry of after) {
    const segments = foldName(stripMd(entry.relPath)).split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const suffix = segments.slice(index).join("/");
      const slot = suffixes.get(suffix);
      if (slot) slot.push(entry);
      else suffixes.set(suffix, [entry]);
    }
  }
  return {
    before: entries,
    after,
    source,
    fromAbs: opts.fromAbs,
    isDestination: opts.isDestination,
    newBasename: opts.newBasename,
    newDir: opts.newDir,
    suffixes
  };
}

/** What a link resolves to in the post-rename model, or why that is not proven. */
type PostRenameResolution = { kind: "entry"; entry: FileEntry } | { kind: "ambiguous" } | { kind: "none" };

/**
 * Resolve `target` from `fromNote` against the post-rename inventory.
 *
 * L4-10 — mirrors {@link findBestMatch} branch for branch, but reports
 * `ambiguous` wherever `findBestMatch` would decide by ENTRY ORDER (several
 * same-basename candidates without a single same-folder winner; several
 * `/`-aligned suffix matches). The order after the move cannot be observed
 * before the move, so a resolution that depends on it is not proven.
 *
 * @internal
 */
function resolveAfterRename(model: PostRenameModel, target: string, fromNote: string): PostRenameResolution {
  const index = indexFor(model.after);
  const key = foldName(stripMd(target));
  if (target.startsWith("./") || target.startsWith("../") || target.includes("/../")) {
    const fromDir = path.dirname(fromNote);
    const joined = path.posix.normalize(path.posix.join(fromDir.split(path.sep).join("/"), target));
    const relative = index.byRelPath.get(foldName(stripMd(joined)));
    if (relative) return { kind: "entry", entry: relative };
  }
  const exact = index.byBasename.get(key) ?? [];
  const soleExact = exact.length === 1 ? exact[0] : undefined;
  if (soleExact !== undefined) return { kind: "entry", entry: soleExact };
  if (exact.length > 1) {
    const fromDir = path.dirname(fromNote);
    const sameDir = exact.filter((entry) => path.dirname(entry.relPath) === fromDir);
    const sameDirOnly = sameDir.length === 1 ? sameDir[0] : undefined;
    if (sameDirOnly !== undefined) return { kind: "entry", entry: sameDirOnly };
    return { kind: "ambiguous" };
  }
  if (target.includes("/")) {
    const exactRel = index.byRelPath.get(key);
    if (exactRel) return { kind: "entry", entry: exactRel };
    const suffixMatches = model.suffixes.get(key) ?? [];
    const suffixOnly = suffixMatches.length === 1 ? suffixMatches[0] : undefined;
    if (suffixOnly !== undefined) return { kind: "entry", entry: suffixOnly };
    if (suffixMatches.length > 1) return { kind: "ambiguous" };
  }
  return { kind: "none" };
}

/**
 * Whether `entry` is a candidate for `target` under ANY branch
 * {@link findBestMatch} consults.
 *
 * @internal
 */
function matchesAnyResolutionBranch(
  model: PostRenameModel,
  entry: FileEntry,
  target: string,
  fromNote: string
): boolean {
  const index = indexFor(model.after);
  const key = foldName(stripMd(target));
  if (target.startsWith("./") || target.startsWith("../") || target.includes("/../")) {
    const fromDir = path.dirname(fromNote);
    const joined = path.posix.normalize(path.posix.join(fromDir.split(path.sep).join("/"), target));
    if (index.byRelPath.get(foldName(stripMd(joined))) === entry) return true;
  }
  if ((index.byBasename.get(key) ?? []).includes(entry)) return true;
  if (target.includes("/")) {
    if (index.byRelPath.get(key) === entry) return true;
    if ((model.suffixes.get(key) ?? []).includes(entry)) return true;
  }
  return false;
}

/** Human-readable form of a post-rename resolution, for refusals. */
function describePostRenameResolution(resolution: PostRenameResolution): string {
  if (resolution.kind === "entry") return resolution.entry.relPath;
  if (resolution.kind === "ambiguous") return "an ambiguous match (several notes share that name)";
  return "nothing";
}

/**
 * Decide what one admitted link becomes, against the post-rename model.
 *
 * L4-10 — the planner used to resolve every link against the PRE-rename
 * inventory only. A link to the renamed note was rewritten to the new basename
 * without checking where that basename resolves afterwards, so `[[Foo]]` and an
 * existing `[[Bar]]` in the same note both became `[[Bar]]` and both resolved
 * to the OTHER `Bar.md`: the two destinations merged irreversibly, and the
 * link still looked healthy. The inverse is just as real — an untouched link
 * that currently resolves to some note can start resolving to the renamed note
 * once the renamed note shares its basename. Both refuse the whole rename here,
 * before the first write. A link that resolves to nothing today is returned
 * unchanged even when the rename would make it live, and so is a link that
 * stops resolving or that points into a destination an explicit `overwrite`
 * replaces: none of those moves an existing link to a different note.
 *
 * @internal
 * @param model - The post-rename model built for this rename.
 * @param candidate - One parsed wikilink / embed occurrence.
 * @param note - The note that carries the link.
 * @returns The raw inner-bracket text to write, the target the parser must read
 *   back from it, and whether the occurrence is a link to the renamed note
 *   (`candidate.raw`, `candidate.target` and `false` when it is not).
 * @throws {Error} When the link would not keep resolving to the same note after the rename.
 */
function planLinkTargetAfterRename(
  model: PostRenameModel,
  candidate: AdmittedLinkCandidate,
  note: FileEntry
): PlannedLinkRewrite {
  const before = findBestMatch(model.before, candidate.target, note.relPath);
  const noteAfter = note.absPath === model.fromAbs ? model.source.relPath : note.relPath;
  // B-01 — the caller must tell a link that belongs to another note from a
  // link to the renamed note whose raw text already equals the new one.
  const untouched: PlannedLinkRewrite = { raw: candidate.raw, target: candidate.target, pointsAtRenamedNote: false };

  // A link to the renamed note itself: its rewritten target must resolve to the moved note.
  if (before !== null && before.absPath === model.fromAbs) {
    const newRaw = rewriteRawTarget(candidate.raw, candidate.target, model.newBasename, model.newDir);
    const newTarget = rewrittenLinkTarget(candidate.target, model.newBasename, model.newDir);
    const after = resolveAfterRename(model, newTarget, noteAfter);
    if (after.kind !== "entry" || after.entry !== model.source) {
      throw new Error(
        `Refusing to rename — the rewritten link [[${newRaw}]] in ${note.relPath} would resolve to ` +
          `${describePostRenameResolution(after)} instead of the renamed note ${model.source.relPath}. ` +
          `Nothing has been written. Rename the colliding note (or edit that link by hand), then retry.`
      );
    }
    return { raw: newRaw, target: newTarget, pointsAtRenamedNote: true };
  }

  // A link that resolved to nothing may become live; that is not a redirect of an existing link.
  if (before === null) return untouched;
  // A link into the destination an explicit overwrite replaces keeps its path.
  if (model.isDestination(before)) return untouched;

  // Any other link must keep resolving to the same note. Only two things can
  // change that: the renamed note becoming a candidate for this target, or the
  // referencing note itself moving to another folder (relative targets and the
  // same-folder preference both depend on it).
  const folderChanged = note.absPath === model.fromAbs && path.dirname(noteAfter) !== path.dirname(note.relPath);
  if (!folderChanged && !matchesAnyResolutionBranch(model, model.source, candidate.target, noteAfter)) {
    return untouched;
  }
  const after = resolveAfterRename(model, candidate.target, noteAfter);
  // A link that stops resolving breaks, but it does not move to another note.
  if (after.kind === "none") return untouched;
  if (after.kind === "entry" && after.entry === before) return untouched;
  throw new Error(
    `Refusing to rename — the existing link [[${candidate.raw}]] in ${note.relPath} would resolve to ` +
      `${describePostRenameResolution(after)} instead of ${before.relPath}. ` +
      `Nothing has been written. Rename one of the colliding notes (or edit that link by hand), then retry.`
  );
}

/** One parser-admitted link occurrence the rename planner may rewrite. */
interface AdmittedLinkCandidate {
  raw: string;
  target: string;
  kind: "wikilink" | "embed";
  sourceStart: number | undefined;
  sourceEnd: number | undefined;
}

/** What the rename planner decided for one admitted occurrence. */
interface PlannedLinkRewrite {
  /** Inner-bracket text the occurrence must carry after the rename. */
  raw: string;
  /** Target text the parser must read back from that inner-bracket text. */
  target: string;
  /** Whether the occurrence is a link to the note being renamed. */
  pointsAtRenamedNote: boolean;
}

/**
 * One link to the renamed note whose literal already carries the new raw text.
 *
 * B-01 — such an occurrence is not rewritten, so no byte would prove that the
 * parser reads the intended target from it. The read-back verification reads
 * these spans from the note the plan read and expects the target the planner
 * resolved for them.
 */
interface UnchangedLinkIntent {
  /** Start offset of the admitted span in the content the plan read. */
  start: number;
  /** End offset of the admitted span in the content the plan read. */
  end: number;
  /** Whether the occurrence is an embed (`![[…]]`) or a plain wikilink. */
  kind: "wikilink" | "embed";
  /** Inner-bracket text the occurrence must carry after the rename. */
  raw: string;
  /** Target text the parser must read back from that inner-bracket text. */
  target: string;
}

/** One exact source span to replace, with the text that replaces it. */
interface LinkSpanRewrite {
  start: number;
  end: number;
  replacement: string;
  /** Inner-bracket text the replacement carries. */
  raw: string;
  /** Target text the parser must read back from that inner-bracket text. */
  target: string;
  /** Whether the occurrence is an embed (`![[…]]`) or a plain wikilink. */
  kind: "wikilink" | "embed";
}

/**
 * Exact source span of one parser-admitted link, or a refusal.
 *
 * L4-08 — a rewrite may replace only the bytes the parser admitted for that
 * link (`sourceStart` / `sourceEnd`), never whatever a literal search finds.
 * The canonical parser masks inline code inside a payload while preserving
 * offsets, so its `raw` can differ from the source bytes; a span that does not
 * hold exactly this link's source text is therefore not rewritable, and the
 * rename refuses before any write instead of editing the wrong bytes or
 * silently leaving a stale backlink behind.
 *
 * @param content - Full file content the span offsets index into.
 * @param candidate - One parsed wikilink / embed occurrence.
 * @param relPath - Vault-relative path named in the refusal.
 * @returns The half-open `[start, end)` span of this link in `content`.
 * @throws {Error} When the span is missing, out of range, does not hold
 *   exactly this link's source text, or a wikilink span is preceded by `!`
 *   in the source (the parser classified the kind from masked text, so the
 *   kind is not proven there).
 */
function admittedLinkSpan(
  content: string,
  candidate: AdmittedLinkCandidate,
  relPath: string
): { start: number; end: number } {
  const expected = `${candidate.kind === "embed" ? "![[" : "[["}${candidate.raw}]]`;
  const { sourceStart, sourceEnd } = candidate;
  if (
    typeof sourceStart !== "number" ||
    typeof sourceEnd !== "number" ||
    !Number.isSafeInteger(sourceStart) ||
    !Number.isSafeInteger(sourceEnd) ||
    sourceStart < 0 ||
    sourceEnd <= sourceStart ||
    sourceEnd > content.length ||
    content.slice(sourceStart, sourceEnd) !== expected ||
    (candidate.kind === "wikilink" && sourceStart > 0 && content[sourceStart - 1] === "!")
  ) {
    throw new Error(
      `Refusing to rename — a link to the renamed note could not be located exactly in ${relPath}: ${expected}. ` +
        `Fix that link by hand, then retry.`
    );
  }
  return { start: sourceStart, end: sourceEnd };
}

/**
 * Apply exact link-span rewrites to `content`.
 *
 * @param content - Full file content.
 * @param rewrites - Spans to replace, in any order; they must not overlap.
 * @param relPath - Vault-relative path named in the refusal.
 * @returns The rewritten content and the number of spans replaced.
 * @throws {Error} When two spans overlap.
 */
function spliceLinkSpanRewrites(
  content: string,
  rewrites: readonly LinkSpanRewrite[],
  relPath: string
): { content: string; count: number } {
  const ordered = [...rewrites].sort((left, right) => left.start - right.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const rewrite of ordered) {
    if (rewrite.start < cursor) {
      throw new Error(`Refusing to rename — overlapping link spans in ${relPath}`);
    }
    parts.push(content.slice(cursor, rewrite.start), rewrite.replacement);
    cursor = rewrite.end;
  }
  parts.push(content.slice(cursor));
  return { content: parts.join(""), count: ordered.length };
}

/** The link view of a parsed note that the read-back verification reads. */
type AdmittedLinks = { readonly wikilinks: readonly Wikilink[]; readonly embeds: readonly Wikilink[] };

/** One expected read-back of a link occurrence in the note this rename leaves behind. */
interface ReadBackExpectation {
  raw: string;
  target: string;
  literal: string;
  role: "rewritten" | "intended" | "untouched";
}

/** The refusal wording for one expected occurrence. */
function readBackRoleLabel(role: ReadBackExpectation["role"]): string {
  if (role === "rewritten") return "the rewritten link";
  if (role === "intended") return "the link to the renamed note";
  return "the link this rename does not touch";
}

/**
 * Prove that the note this rename would leave behind reads back exactly as the
 * plan intends.
 *
 * B-01 (Codex BLOCKER-1, MiniMax M4 BLOCKER-1) — a writer that composes
 * `[[${raw}]]` / `![[${raw}]]` from a note name must prove that the parser
 * reads the bytes it is about to write as the link it means. The planner used
 * to prove only that the SYNTHETIC target resolves in the post-rename
 * inventory, so a destination name carrying `|`, `#`, `^`, `]`, a line
 * terminator or edge whitespace was written as a literal that reads back as a
 * different target — or as no link at all — while the tool reported success.
 *
 * The literal is proved IN CONTEXT: the rewritten content is parsed again by
 * the same {@link parseNote} the next read runs, with the same call shape —
 * `Vault.readNote` passes no `limits` argument and neither does this check, so
 * both sides use the production defaults this call site was verified against.
 * That matters because the parser strips code spans across the whole note
 * before it extracts links, so a backtick in the destination name can pair
 * with code elsewhere in the note and hide a link this rename never touched.
 *
 * Three kinds of occurrence are checked. Every span this rename replaces must
 * read back with the raw text and target the plan intended. Every occurrence
 * that already carried the new raw text — a link to the renamed note that
 * needs no byte change — must read back with the target the plan intended for
 * it, because the parser may still read another target from that literal.
 * Every other link the original content admitted must still be admitted at its
 * shifted span with the same kind, raw text and target. The rewritten note
 * must also admit exactly as many links as the original. A parse failure on
 * the rewritten content propagates and refuses the rename, which is the
 * fail-closed direction.
 *
 * @internal
 * @param before - Parsed form of the content the plan read.
 * @param rewrites - The exact spans this rename replaces, with their intended read-back.
 * @param unchangedIntents - Links to the renamed note whose literal already carries the new raw text.
 * @param after - The content this note would hold afterwards: the rewritten
 *   content, or the original bytes when this rename replaces no span in it.
 * @param relPath - Vault-relative path named in the refusal.
 * @throws {Error} When that content would not read back as the plan intends,
 *   including when this rename changes no byte of it.
 */
function assertRewrittenLinksReadBack(
  before: AdmittedLinks,
  rewrites: readonly LinkSpanRewrite[],
  unchangedIntents: readonly UnchangedLinkIntent[],
  after: string,
  relPath: string
): void {
  const reparsed = parseNote(after);
  const admitted = new Map<string, Wikilink>();
  for (const link of reparsed.wikilinks) admitted.set(`wikilink:${link.sourceStart}:${link.sourceEnd}`, link);
  for (const link of reparsed.embeds) admitted.set(`embed:${link.sourceStart}:${link.sourceEnd}`, link);

  const ordered = [...rewrites].sort((left, right) => left.start - right.start);
  const replacedSpans = new Set(ordered.map((rewrite) => `${rewrite.start}:${rewrite.end}`));
  const intentsBySpan = new Map<string, UnchangedLinkIntent>();
  for (const intent of unchangedIntents) intentsBySpan.set(`${intent.kind}:${intent.start}:${intent.end}`, intent);

  const expected = new Map<string, ReadBackExpectation>();
  let shift = 0;
  for (const rewrite of ordered) {
    const start = rewrite.start + shift;
    expected.set(`${rewrite.kind}:${start}:${start + rewrite.replacement.length}`, {
      raw: rewrite.raw,
      target: rewrite.target,
      literal: rewrite.replacement,
      role: "rewritten"
    });
    shift += rewrite.replacement.length - (rewrite.end - rewrite.start);
  }

  const original = [
    ...before.wikilinks.map((link) => ({ kind: "wikilink" as const, link })),
    ...before.embeds.map((link) => ({ kind: "embed" as const, link }))
  ].sort((left, right) => (left.link.sourceStart ?? -1) - (right.link.sourceStart ?? -1));
  const coveredIntents = new Set<string>();
  let index = 0;
  let running = 0;
  for (const { kind, link } of original) {
    const start = link.sourceStart ?? -1;
    const end = link.sourceEnd ?? -1;
    if (replacedSpans.has(`${start}:${end}`)) continue;
    while (index < ordered.length) {
      const rewrite = ordered[index];
      if (rewrite === undefined || rewrite.end > start) break;
      running += rewrite.replacement.length - (rewrite.end - rewrite.start);
      index += 1;
    }
    const shiftedStart = start + running;
    const shiftedEnd = end + running;
    const intentKey = `${kind}:${start}:${end}`;
    const intent = intentsBySpan.get(intentKey);
    if (intent !== undefined) coveredIntents.add(intentKey);
    expected.set(`${kind}:${shiftedStart}:${shiftedEnd}`, {
      raw: intent?.raw ?? link.raw,
      target: intent?.target ?? link.target,
      literal: after.slice(shiftedStart, shiftedEnd),
      role: intent === undefined ? "untouched" : "intended"
    });
  }

  const problems: string[] = [];
  for (const intent of unchangedIntents) {
    if (coveredIntents.has(`${intent.kind}:${intent.start}:${intent.end}`)) continue;
    problems.push(
      `the link to the renamed note at offset ${intent.start} could not be located in the note this rename read`
    );
  }
  for (const [key, want] of expected) {
    const got = admitted.get(key);
    const label = readBackRoleLabel(want.role);
    if (got === undefined) {
      problems.push(`${label} ${want.literal} would not be a link at that position`);
    } else if (got.raw !== want.raw || got.target !== want.target) {
      const readBack = `a link to ${JSON.stringify(got.target)} (raw ${JSON.stringify(got.raw)})`;
      const insteadOf =
        want.role === "intended" ? ` instead of the intended target ${JSON.stringify(want.target)}` : "";
      problems.push(`${label} ${want.literal} would read back as ${readBack}${insteadOf}`);
    }
  }
  const beforeCount = before.wikilinks.length + before.embeds.length;
  const afterCount = reparsed.wikilinks.length + reparsed.embeds.length;
  if (afterCount !== beforeCount) {
    problems.push(`the rewritten note would admit ${afterCount} links instead of ${beforeCount}`);
  }
  if (problems.length === 0) return;
  const reported = problems.slice(0, 3);
  const overflow = problems.length > reported.length ? ` (+${problems.length - reported.length} more)` : "";
  throw new Error(
    `Refusing to rename — the links in ${relPath} would not read back as the plan intends: ` +
      `${reported.join("; ")}${overflow}. Nothing has been written. Choose a destination name whose ` +
      `wikilink form reads back unchanged (no |, #, ^ or ] in the name, no backtick that would pair with ` +
      `code in the note, no leading or trailing whitespace, no line break), or edit that link by hand, ` +
      `then retry.`
  );
}

/**
 * Walk file content line-by-line and rewrite wikilink / embed literals
 * outside fenced code blocks.
 *
 * Toggles `inFence` at any line opening or closing a ` ``` ` or `~~~`
 * block; lines inside a fence are passed through verbatim. Outside fences,
 * each entry in `oldRawsToNew` produces a `[[old]]` → `[[new]]` or
 * `![[old]]` → `![[new]]` rewrite (per `kind`). No production caller since
 * L4-08: {@link renameNote} rewrites only parser-admitted link spans, because
 * a literal search also rewrites matching text inside inline code and YAML
 * frontmatter. Retained as the exported literal rewriter its fence and
 * line-terminator controls pin.
 *
 * v4.0.0 (audit A2-08 / A1-02) — the fence walk is the shared container-aware one
 * (`src/fence.ts`): a fence inside a block quote or callout shields its lines, a leading UTF-8
 * BOM does not hide an opener, and the lines of a frontmatter block the parser accepts take no
 * part in the state machine, so a `~~~` inside a YAML literal cannot open a phantom fence over
 * the body. Frontmatter lines themselves stay ordinary text.
 *
 * @internal
 * @param content - Full file content.
 * @param oldRawsToNew - Map from old raw inner-bracket text to new raw +
 *   link kind.
 * @returns `{ content, count }` — count is the total number of literal
 *   replacements applied.
 * @example
 * ```ts
 * const map = new Map([["Foo", { kind: "wikilink", newRaw: "Bar" }]]);
 * rewriteOutsideCodeFences("See [[Foo]]\n```\n[[Foo]]\n```", map);
 * // → { content: "See [[Bar]]\n```\n[[Foo]]\n```", count: 1 }
 * ```
 */
export function rewriteOutsideCodeFences(
  content: string,
  oldRawsToNew: Map<string, { kind: "wikilink" | "embed"; newRaw: string }>
): { content: string; count: number } {
  const { lines, ends } = splitLinesWithEnds(content);
  const frontmatterLines = acceptedFrontmatterLineCount(lines, ends);
  let fenceMarker: FenceState | null = null;
  const listContext = createFenceListContext();
  let count = 0;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (i >= frontmatterLines) {
      const st = advanceFence(fenceInputLine(lines, i), fenceMarker);
      foldFenceListContext(fenceInputLine(lines, i), fenceMarker, st.marker, listContext);
      fenceMarker = st.marker;
      if (st.delimiter || fenceMarker !== null) {
        // A block-fence delimiter, or any line inside the fence (incl. a mismatched-char
        // inner fence, which is literal code) — copy verbatim, never rewrite.
        out.push(line);
        continue;
      }
    }
    let mutated = line;
    for (const [oldRaw, { kind, newRaw }] of oldRawsToNew) {
      const oldLit = `${kind === "embed" ? "![[" : "[["}${oldRaw}]]`;
      const newLit = `${kind === "embed" ? "![[" : "[["}${newRaw}]]`;
      if (oldLit === newLit) continue;
      // Use indexOf-based replacement so we count occurrences accurately.
      let idx = mutated.indexOf(oldLit);
      while (idx !== -1) {
        mutated = mutated.slice(0, idx) + newLit + mutated.slice(idx + oldLit.length);
        count += 1;
        idx = mutated.indexOf(oldLit, idx + newLit.length);
      }
    }
    out.push(mutated);
  }
  return { content: out.map((l, i) => l + (ends[i] ?? "")).join(""), count };
}

/**
 * Generic code-fence-aware substring replacer.
 *
 * Walks line-by-line, tracks ` ``` ` and `~~~` fences, and replaces every
 * occurrence of `search` with `replace` outside fenced blocks. The
 * code-fence skip is the critical correctness property — bulk
 * find/replace on documentation that wipes out example snippets is a
 * historical foot-gun.
 *
 * v4.0.0 (audit A2-08 / A1-02) — the fence walk is the shared container-aware one
 * (`src/fence.ts`): a fence written inside a block quote or an Obsidian callout shields its
 * lines, a leading UTF-8 BOM does not hide an opener, and the lines of a frontmatter block the
 * parser accepts take no part in the state machine. Frontmatter lines themselves stay ordinary
 * text.
 *
 * @internal
 * @param content - Full file content.
 * @param search - Literal substring to find. Empty string returns content
 *   unchanged with `count: 0`.
 * @param replace - Replacement text (may be empty).
 * @param caseSensitive - When false, match is case-insensitive but the
 *   replacement is inserted verbatim from `replace`.
 * @returns `{ content, count }` — rewritten content + replacement count.
 * @example
 * ```ts
 * replaceStringOutsideCodeFences("Hello WORLD\n```\nWORLD\n```", "world", "Earth", false);
 * // → { content: "Hello Earth\n```\nWORLD\n```", count: 1 }
 * ```
 */
export function replaceStringOutsideCodeFences(
  content: string,
  search: string,
  replace: string,
  caseSensitive: boolean
): { content: string; count: number } {
  // v4.0.0 (external audit № 1, finding 8) — one implementation only: this
  // is the unbounded projection of {@link replaceStringOutsideCodeFencesBounded},
  // so the two can never drift on fence handling, folding or match advance.
  const bounded = replaceStringOutsideCodeFencesBounded(
    content,
    search,
    replace,
    caseSensitive,
    Number.POSITIVE_INFINITY
  );
  return { content: bounded.content, count: bounded.count };
}

/**
 * Bounded variant of {@link replaceStringOutsideCodeFences}: it refuses an
 * over-limit rewrite BEFORE the rewritten note exists in memory.
 *
 * v4.0.0 (external audit № 1, finding 8) — `replace_in_notes` used to
 * materialize the whole rewritten note and only then ask
 * `Buffer.byteLength(rewritten)` whether it exceeded `maxFileBytes`. With a
 * short `search` and a `replace` of up to `MAX_QUERY_LEN` characters, a note
 * that is comfortably inside the READ cap can project to a result that is
 * orders of magnitude larger, so memory was spent before the limit was
 * consulted — in `dry_run` exactly as in apply mode. This walks the same
 * fence-aware line sequence and the same per-line match sequence, projects
 * the UTF-8 size of the result first, and stops as soon as the projection
 * exceeds `maxBytes`. Only a note whose projection fits is materialized, so
 * what this function retains can never exceed `maxBytes`.
 *
 * When `overLimit` is true: `content` is the EMPTY STRING (nothing was
 * materialized), `projectedBytes` is a LOWER BOUND that already exceeds
 * `maxBytes`, and `count` may be partial. Callers must treat `overLimit` as
 * a refusal and must not read `content` or `count` from it.
 *
 * The projection is re-verified against the materialized result before it is
 * returned, so a future divergence between the projector and the rewriter
 * fails CLOSED (refusal) instead of letting an over-limit note through.
 *
 * v4.0.0 (audit A2-08 / A1-02) — the fence walk is the shared container-aware one
 * (`src/fence.ts`): a fence written inside a block quote or an Obsidian callout shields its
 * lines, a leading UTF-8 BOM does not hide an opener, and the lines of a frontmatter block the
 * parser accepts take no part in the state machine, so a `~~~` inside a YAML literal cannot
 * pair with a delimiter in the body. Frontmatter lines themselves stay ordinary text and keep
 * their own projection.
 *
 * @internal
 * @param content - Full file content.
 * @param search - Literal substring to find. Empty string returns content
 *   unchanged with `count: 0`.
 * @param replace - Replacement text (may be empty).
 * @param caseSensitive - When false, match is case-insensitive but the
 *   replacement is inserted verbatim from `replace`.
 * @param maxBytes - Hard UTF-8 byte ceiling for the rewritten note.
 * @returns `{ content, count, projectedBytes, overLimit }`.
 * @example
 * ```ts
 * replaceStringOutsideCodeFencesBounded("aaa", "a", "BB", true, 4);
 * // → { content: "", count: 3, projectedBytes: 6, overLimit: true }
 * ```
 */
export function replaceStringOutsideCodeFencesBounded(
  content: string,
  search: string,
  replace: string,
  caseSensitive: boolean,
  maxBytes: number
): { content: string; count: number; projectedBytes: number; overLimit: boolean } {
  if (!search) {
    const bytes = Buffer.byteLength(content, "utf8");
    return { content, count: 0, projectedBytes: bytes, overLimit: bytes > maxBytes };
  }
  const { lines, ends } = splitLinesWithEnds(content);
  const frontmatterLines = acceptedFrontmatterLineCount(lines, ends);
  // v3.11.1-rc.1 — fold the needle PER CODE POINT (foldForMatch), NOT whole-string
  // `search.toLowerCase()`: whole-string fold applies Greek word-final-sigma (Σ→ς) while
  // replaceLineOnce folds the line per code point (Σ→σ), so a case-insensitive search
  // ending in a capital Σ silently matched nothing. Both sides now fold identically.
  const needle = caseSensitive ? search : foldForMatch(search);
  const replaceBytes = Buffer.byteLength(replace, "utf8");
  let fenceMarker: FenceState | null = null;
  const listContext = createFenceListContext();
  let count = 0;
  let projected = 0;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const end = ends[i] ?? "";
    const lineEndBytes = Buffer.byteLength(end, "utf8");
    if (i >= frontmatterLines) {
      const st = advanceFence(fenceInputLine(lines, i), fenceMarker);
      foldFenceListContext(fenceInputLine(lines, i), fenceMarker, st.marker, listContext);
      fenceMarker = st.marker;
      if (st.delimiter || fenceMarker !== null) {
        // delimiter or in-fence (incl. mismatched-char inner fence = literal code) → verbatim
        projected += Buffer.byteLength(line, "utf8") + lineEndBytes;
        if (projected > maxBytes) return { content: "", count, projectedBytes: projected, overLimit: true };
        out.push(line);
        continue;
      }
    }
    const proj = projectLineRewrite(
      line,
      search,
      needle,
      replaceBytes,
      caseSensitive,
      maxBytes - projected - lineEndBytes
    );
    if (proj.overBudget) {
      // `proj.bytes > budget` ⇒ `projected + proj.bytes + lineEndBytes > maxBytes`.
      return {
        content: "",
        count: count + proj.n,
        projectedBytes: projected + proj.bytes + lineEndBytes,
        overLimit: true
      };
    }
    projected += proj.bytes + lineEndBytes;
    const r = replaceLineOnce(line, search, needle, replace, caseSensitive);
    out.push(r.line);
    count += r.n;
  }
  const built = out.map((l, i) => l + (ends[i] ?? "")).join("");
  const actual = Buffer.byteLength(built, "utf8");
  if (actual > maxBytes) return { content: "", count, projectedBytes: actual, overLimit: true };
  return { content: built, count, projectedBytes: actual, overLimit: false };
}

/**
 * Replace every non-overlapping occurrence of `search` in a single line, O(n).
 *
 * @internal
 * v3.11.0-rc.18 (rc.17 external audit, Codex) — replaces the prior per-occurrence
 * `slice + concat` rebuild (and, in the case-insensitive branch, a full
 * `mutated.toLowerCase()` recompute on EVERY replacement). That was O(n²) per line:
 * a write-enabled bearer client could push a 5000-char single-match line through
 * `replace_in_notes` and burn ~30 s of CPU (RESOURCE-DOS-replace-in-notes-expansion).
 * This builder copies each char at most once → O(n).
 *
 * It also fixes DATA-INTEGRITY-replace-in-notes-unicode-lower-index: the old
 * case-insensitive branch found the match index in `line.toLowerCase()` but sliced
 * the ORIGINAL `line` at that index. `String.toLowerCase()` is NOT length-preserving
 * (`"İ"` → `"i̇"`, 1 unit → 2), so any match after an expanding char was
 * applied at the wrong offset (`İX` + search `x` wrote `İXY` instead of `İY`). Here
 * the folded line is built ONCE with a per-folded-unit map back to the original
 * `[start, end)` span, so a folded match index always resolves to whole original chars.
 *
 * v3.11.1-rc.1 (v3.11.0 STABLE external audit — anti-anchoring) — the fold is now PER CODE
 * POINT and the `needle` is `foldForMatch(search)` (also per code point), closing a SILENT
 * under-replace: the prior `needle = search.toLowerCase()` folded the whole string, which
 * applies Greek word-final sigma (`"ΟΔΟΣ"` → `"οδος"`, final `ς`), while the line folded
 * per char (`Σ`→`σ`), so `lowered.indexOf(needle)` missed → a case-insensitive replace of a
 * Greek term ending in `Σ` reported 0 replacements. Same case-fold-asymmetry class as rc.18.
 */
function replaceLineOnce(
  line: string,
  search: string,
  needle: string,
  replace: string,
  caseSensitive: boolean
): { line: string; n: number } {
  let result = "";
  let n = 0;
  if (caseSensitive) {
    let cursor = 0;
    let idx = line.indexOf(search);
    while (idx !== -1) {
      result += line.slice(cursor, idx) + replace;
      cursor = idx + search.length;
      n += 1;
      idx = line.indexOf(search, cursor); // scan the ORIGINAL — never re-match the inserted `replace`
    }
    return { line: result + line.slice(cursor), n };
  }
  // Case-insensitive — fold once, mapping each folded code unit back to the original span.
  // v3.11.1-rc.1: iterate by CODE POINT (not UTF-16 unit) so the fold matches `foldForMatch`
  // (which produced `needle`) for ALL chars — a per-unit `charAt` loop splits an astral
  // surrogate pair and leaves astral case-folding chars (e.g. Deseret 𐐀→𐐨) UNfolded, the
  // same needle/haystack asymmetry on the astral plane. `width` is the original char's span
  // (1 or 2 units); each folded unit maps back to the whole `[oi, oi+width)` source char, so
  // a length-changing fold (İ U+0130 → "i̇") still resolves to whole original chars (rc.18).
  // v4.0.0 (audit № 1, finding 8) — the span map now comes from the shared
  // {@link foldLineWithSpans}, which the non-materializing projector uses too.
  const { lowered, startOf, endOf } = foldLineWithSpans(line);
  let cursor = 0; // next ORIGINAL index to copy from
  let li = lowered.indexOf(needle);
  while (li !== -1) {
    const origStart = startOf[li] ?? line.length;
    const origEnd = endOf[li + needle.length - 1] ?? line.length;
    result += line.slice(cursor, origStart) + replace;
    cursor = origEnd;
    n += 1;
    li = lowered.indexOf(needle, li + needle.length);
  }
  return { line: result + line.slice(cursor), n };
}

/**
 * Fold `line` per code point and map every folded unit back to the
 * `[start, end)` span of the ORIGINAL character that produced it.
 *
 * v3.11.1-rc.1 — iterating by CODE POINT (not UTF-16 unit) keeps the fold
 * identical to `foldForMatch`, which produced the needle; a per-unit loop
 * splits an astral surrogate pair and leaves astral case-folding chars
 * unfolded. `width` is the original char's span (1 or 2 UTF-16 units), and
 * each folded unit maps back to the whole source char, so a length-changing
 * fold (`İ` U+0130 → "i̇") still resolves to whole original chars.
 *
 * v4.0.0 (external audit № 1, finding 8) — extracted so the materializing
 * rewriter ({@link replaceLineOnce}) and the non-materializing projector
 * ({@link projectLineRewrite}) cannot diverge on the fold.
 *
 * @internal
 * @param line - The line to fold.
 * @returns The folded line plus the per-folded-unit original span maps.
 */
function foldLineWithSpans(line: string): { lowered: string; startOf: number[]; endOf: number[] } {
  const startOf: number[] = [];
  const endOf: number[] = [];
  let lowered = "";
  let oi = 0;
  while (oi < line.length) {
    const cp = line.codePointAt(oi);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const width = ch.length; // 1 or 2 UTF-16 units in the ORIGINAL line
    const lc = ch.toLowerCase(); // context-free per code point; may expand to 1+ units
    lowered += lc;
    for (let j = 0; j < lc.length; j++) {
      startOf.push(oi);
      endOf.push(oi + width);
    }
    oi += width;
  }
  return { lowered, startOf, endOf };
}

/**
 * Project the UTF-8 byte length of {@link replaceLineOnce}'s output WITHOUT
 * building it.
 *
 * v4.0.0 (external audit № 1, finding 8) — `replace_in_notes` must not spend
 * memory on a result it is going to refuse. This walks exactly the same match
 * sequence as `replaceLineOnce` (same needle, same cursor advance, same
 * `slice(cursor, start)` copy spans) and accumulates the byte length of what
 * that function WOULD produce, so the two cannot disagree. The rewritten line
 * is never allocated here; the only per-match allocation is the short copied
 * span whose length is measured.
 *
 * @internal
 * @param line - The single line to project.
 * @param search - Literal substring to find.
 * @param needle - `search` when case-sensitive, `foldForMatch(search)` otherwise.
 * @param replaceBytes - UTF-8 byte length of `replace`.
 * @param caseSensitive - Same flag `replaceLineOnce` receives.
 * @param budget - Remaining byte allowance. The walk stops as soon as the
 *   projection exceeds it, so `overBudget` implies `bytes > budget`.
 * @returns `{ n, bytes, overBudget }` — `n` counts the matches visited so far
 *   and is partial when `overBudget` is true.
 */
function projectLineRewrite(
  line: string,
  search: string,
  needle: string,
  replaceBytes: number,
  caseSensitive: boolean,
  budget: number
): { n: number; bytes: number; overBudget: boolean } {
  let n = 0;
  let bytes = 0;
  let cursor = 0;
  if (caseSensitive) {
    let idx = line.indexOf(search);
    while (idx !== -1) {
      bytes += Buffer.byteLength(line.slice(cursor, idx), "utf8") + replaceBytes;
      cursor = idx + search.length;
      n += 1;
      if (bytes > budget) return { n, bytes, overBudget: true };
      idx = line.indexOf(search, cursor); // scan the ORIGINAL — never re-match the inserted `replace`
    }
    bytes += Buffer.byteLength(line.slice(cursor), "utf8");
    return { n, bytes, overBudget: bytes > budget };
  }
  const { lowered, startOf, endOf } = foldLineWithSpans(line);
  let li = lowered.indexOf(needle);
  while (li !== -1) {
    const origStart = startOf[li] ?? line.length;
    const origEnd = endOf[li + needle.length - 1] ?? line.length;
    bytes += Buffer.byteLength(line.slice(cursor, origStart), "utf8") + replaceBytes;
    cursor = origEnd;
    n += 1;
    if (bytes > budget) return { n, bytes, overBudget: true };
    li = lowered.indexOf(needle, li + needle.length);
  }
  bytes += Buffer.byteLength(line.slice(cursor), "utf8");
  return { n, bytes, overBudget: bytes > budget };
}

/**
 * Compose a complete note string from optional frontmatter and a body.
 *
 * Delegates to the shared `stringifyFrontmatter` (backed by js-yaml) so YAML-special
 * strings — date-like (`"2026-05-03"`), `!`-prefixed, pipe-containing, etc.
 * — round-trip safely. Replaces an older hand-rolled renderer that
 * silently corrupted a long tail of valid string values. Empty / missing
 * frontmatter returns `content` verbatim (no leading `---` delimiter).
 *
 * @internal
 * @param frontmatter - YAML to serialize. Omitted or empty for body-only.
 * @param content - Body content (no leading `---` delimiter — `composeNote`
 *   adds them).
 * @returns The full note string ready for `vault.writeNote`.
 * @example
 * ```ts
 * composeNote({ status: "draft" }, "# Title\n\nBody");
 * // → "---\nstatus: draft\n---\n# Title\n\nBody"
 * composeNote(undefined, "Body");
 * // → "Body"
 * ```
 */
export function composeNote(frontmatter: Record<string, unknown> | undefined, content: string): string {
  if (!frontmatter || Object.keys(frontmatter).length === 0) return content;
  // Use `stringifyFrontmatter` (backed by js-yaml) so YAML-special strings —
  // date-like ("2026-05-03"), !-prefixed, pipe-containing, etc. — are
  // round-trip-safe. The hand-rolled renderer this replaced silently corrupted
  // a long tail of valid string values (e.g. "due: 2026-05-03" came back as a
  // Date object on read).
  return stringifyFrontmatter(content, frontmatter);
}

/**
 * Extract tags from a frontmatter map as a lowercased, `#`-stripped array.
 *
 * Accepts both Obsidian-common shapes:
 * - `tags: [foo, bar]` — YAML array
 * - `tags: "foo bar"` / `tags: "foo, bar"` — space- or comma-separated string
 * - `tag: ...` — singular variant (some users prefer this)
 *
 * Returns `[]` when the field is absent or has an unsupported shape.
 *
 * @internal
 * @param fm - Parsed frontmatter map.
 * @returns Lowercased, `#`-stripped tag strings. Original order preserved
 *   for array input; split order for string input.
 * @example
 * ```ts
 * extractFrontmatterTagsLower({ tags: ["#Foo", "BAR"] });
 * // → ["foo", "bar"]
 * extractFrontmatterTagsLower({ tag: "draft, rag" });
 * // → ["draft", "rag"]
 * ```
 */
export function extractFrontmatterTagsLower(fm: Record<string, unknown>): string[] {
  // v3.11.0-rc.13 (rc.12-audit AUD-03) — fold the `tags`/`tag` KEY (producer sibling of H1).
  const raw = lookupFoldedAny(fm, ["tags", "tag"]);
  if (!raw) return [];
  const list: string[] = Array.isArray(raw)
    ? raw.filter((t): t is string => typeof t === "string")
    : typeof raw === "string"
      ? raw.split(/[,\s]+/).filter(Boolean)
      : [];
  return list.map((t) => foldTag(t)); // v3.11.0-rc.9 (L-TAG-1) — strip `#` + NFC + lowercase
}

/**
 * Resolve a periodic-note alias to its corresponding date-format basename.
 *
 * Accepts `"daily"` / `"today"` (→ `YYYY-MM-DD`), `"weekly"` (→ `YYYY-Www`,
 * ISO 8601 week number, Monday-based), or `"monthly"` (→ `YYYY-MM`). All
 * other inputs return `null`. The format strings match Obsidian's default
 * Daily-Notes / Periodic-Notes plugin conventions; custom formats are
 * out-of-scope — users with non-default conventions should address notes by
 * exact name. Used as a last-resort fallback in {@link resolveTarget} after
 * the plugin-config-aware resolver misses.
 *
 * @internal
 * @param title - Possible alias string (case-insensitive).
 * @returns The basename (no `.md` extension), or `null` if `title` isn't
 *   one of the supported aliases.
 * @example
 * ```ts
 * resolvePeriodicAlias("today");
 * // → "2026-05-15" (on 2026-05-15)
 * resolvePeriodicAlias("weekly");
 * // → "2026-W20"
 * resolvePeriodicAlias("monthly");
 * // → "2026-05"
 * ```
 */
export function resolvePeriodicAlias(title: string): string | null {
  const lower = title.trim().toLowerCase();
  if (lower !== "daily" && lower !== "today" && lower !== "weekly" && lower !== "monthly") {
    return null;
  }
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  if (lower === "daily" || lower === "today") return `${yyyy}-${mm}-${dd}`;
  if (lower === "monthly") return `${yyyy}-${mm}`;
  // ISO week number (Mon-based, ISO 8601). Weekly format: YYYY-Www.
  const target = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const dayNum = target.getUTCDay() || 7; // Mon=1..Sun=7
  target.setUTCDate(target.getUTCDate() + 4 - dayNum); // Thursday of this week
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target.valueOf() - yearStart.valueOf()) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Suggest up to 3 vault-relative paths whose basename or path looks similar
 * to a missing target — used to enrich "note not found" errors.
 *
 * Helpful for LLMs that mistype a note name (e.g. `"Hybrid Reterival"` →
 * suggests `"Hybrid Retrieval"`). Tiered scoring: exact match (100), prefix
 * overlap (70), substring containment (50), relpath containment (30).
 * Failures are swallowed — the suggestion path must never surface its own
 * errors to the caller.
 *
 * @internal
 * @param vault - The vault.
 * @param target - The missed target string (with or without `.md`).
 * @param entries - v3.10.0-rc.67 (round-3 re-sweep, DoS) — OPTIONAL pre-fetched
 *   `listMarkdown()` result. When a caller already holds the vault listing (e.g.
 *   `validateNoteProposal`, which scans many wikilinks in one request), pass it
 *   so this helper does NOT re-walk the whole vault PER broken link — a fresh
 *   `listMarkdown()` per call is an O(broken-links × vault-size) filesystem-walk
 *   amplifier on the single event loop (a serve-http DoS via the always-on,
 *   bearer-reachable tool). Omitted → fetches once (the standalone contract).
 * @returns Up to 3 vault-relative paths, sorted by similarity score desc.
 *   Empty array on any error or no candidates.
 * @example
 * ```ts
 * const hints = await suggestSimilar(vault, "Hybrid Reterival");
 * // → ["Concepts/Hybrid Retrieval.md", "Reference/Retrieval.md"]
 * ```
 */
export async function suggestSimilar(vault: Vault, target: string, entries?: FileEntry[]): Promise<string[]> {
  try {
    const all = entries ?? (await vault.listMarkdown());
    const lower = foldName(target.replace(/\.md$/i, ""));
    const ranked = all
      .map((e) => {
        const baseLower = foldName(stripMd(e.basename));
        const relLower = foldName(e.relPath);
        let score = 0;
        if (baseLower === lower) score = 100;
        else if (baseLower.startsWith(lower) || lower.startsWith(baseLower)) score = 70;
        else if (baseLower.includes(lower) || lower.includes(baseLower)) score = 50;
        else if (relLower.includes(lower)) score = 30;
        return { path: e.relPath, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    return ranked.map((r) => r.path);
  } catch {
    return [];
  }
}

/**
 * Whether a path names a Markdown note, decided the way the WRITE PRIMITIVE
 * decides it.
 *
 * `Vault.writeNoteContent` trims the path it is handed and then appends `.md`
 * when the TRIMMED name does not already end in `.md` (`src/vault.ts`). A
 * write caller must classify a requested path the same way, so a padded name
 * such as `Trailing.md ` is recognized as the Markdown note it is — one the
 * primitive itself refuses to address (`Refusing to write — the target path is
 * not canonical`) — instead of a non-Markdown stem to be completed into
 * `Trailing.md .md`.
 *
 * v4.0.0 — classifying the RAW string made the resolver search for that
 * candidate and then PREEMPT the primitive's documented refusal with a claim
 * about a path the write path never addresses. Read callers keep the raw
 * classification: their two-candidate walk is unchanged.
 */
function isMarkdownPath(candidate: string): boolean {
  return candidate.trim().toLowerCase().endsWith(".md");
}

/**
 * Resolve one basename title for a WRITE caller: the single note that has it,
 * or `null` when none does.
 *
 * L4-06 — every alias-shaped fallback on the write side (a literal title, a
 * folder-less periodic basename, the legacy `today` / `weekly` / `monthly`
 * alias) resolves through this one rule. `Vault.findByTitle` returns the first
 * walk-order match, so before this the legacy alias could hand a write the
 * wrong same-basename note whenever the configured periodic path did not exist.
 *
 * @param vault - The vault.
 * @param title - Title without `.md` (case-insensitive basename match).
 * @returns The single matching entry, or `null` when no note has that basename.
 * @throws {Error} When more than one note shares the basename.
 */
async function findWriteTargetByTitle(vault: Vault, title: string): Promise<FileEntry | null> {
  const all = await vault.findAllByTitle(title);
  if (all.length > 1) {
    throw ambiguousTitleError(title, all);
  }
  return all[0] ?? null;
}

/** The refusal a WRITE caller gets when several notes share the basename an alias resolved to. */
function ambiguousTitleError(title: string, matches: readonly FileEntry[]): Error {
  const shown = matches.slice(0, 8);
  const candidates = shown.map((e) => e.relPath).join(", ");
  return new Error(
    `Ambiguous title "${title}" — ${matches.length} notes share that basename: ${candidates}. ` +
      `Pass an explicit \`path\` argument instead (e.g. \`path: "${matches[0]?.relPath ?? "..."}"\` for the first match).`
  );
}

/**
 * Resolve one ALIAS-shaped basename for a WRITE caller, at the vault root only.
 *
 * L4-09 — the folder-less periodic basename and the legacy `today` / `weekly` /
 * `monthly` alias are the two fallback branches a write reaches when the
 * configured periodic path does not exist. Both resolve by BASENAME, and
 * `Vault.findAllByTitle` searches the WHOLE vault, so a single same-named note
 * in another folder used to become the write target: `frontmatter_set({ title:
 * "today" })` deleted a key from an archive note the user never configured.
 * A write through an alias therefore never leaves the vault root — the
 * documented location of the legacy formats.
 *
 * Read callers are unaffected: they keep `Vault.findByTitle`, because a read
 * that returns a best-effort match mutates nothing.
 *
 * @param vault - The vault.
 * @param title - Title without `.md` (case-insensitive basename match).
 * @returns `{ entry }` for the single vault-root match; `{ entry: null, foreign }`
 *   when the only matches live OUTSIDE the vault root; `{ entry: null, foreign: [] }`
 *   when nothing matches at all.
 * @throws {Error} When more than one vault-root note shares the basename, or
 *   when several notes anywhere share it and none of them is at the vault root.
 */
async function findWriteAliasTargetAtRoot(
  vault: Vault,
  title: string
): Promise<{ entry: FileEntry | null; foreign: FileEntry[] }> {
  const all = await vault.findAllByTitle(title);
  const atRoot = all.filter((entry) => !entry.relPath.includes("/"));
  if (atRoot.length > 1) {
    throw ambiguousTitleError(title, atRoot);
  }
  const soleRoot = atRoot[0];
  if (soleRoot !== undefined) return { entry: soleRoot, foreign: [] };
  if (all.length > 1) {
    throw ambiguousTitleError(title, all);
  }
  return { entry: null, foreign: all };
}

/**
 * L4-09 — the refusal for a write alias whose only matches live outside the vault root.
 *
 * @param title - The alias the caller passed (`today`, `weekly`, …).
 * @param foreign - Every same-named note that is NOT at the vault root.
 * @returns The refusal message; the caller throws it before any write.
 */
function periodicAliasForeignRefusal(title: string, foreign: readonly FileEntry[]): string {
  const shown = foreign
    .slice(0, 8)
    .map((entry) => entry.relPath)
    .join(", ");
  const more = foreign.length > 8 ? `, and ${foreign.length - 8} more` : "";
  return (
    `Refusing to resolve the periodic alias "${title}" for a write operation — no note with that name exists at the ` +
    `vault root, and the only note(s) with that name live elsewhere: ${shown}${more}. ` +
    `A write through an alias never leaves the vault root; pass an explicit \`path\` argument if you mean one of them.`
  );
}

/**
 * Resolve a note target by either `path` or `title`, with periodic-alias and
 * fuzzy-suggestion fallbacks.
 *
 * The universal target-resolver used by every read/write tool. Resolution
 * order:
 * 1. If `path` is set → try exact path (with `.md` appended if missing).
 * 2. If `title` is set → try literal title match.
 * 3. If `title` is one of the periodic aliases (`daily` / `today` / `weekly` /
 *    `monthly`) → respect the user's Daily-Notes / Periodic-Notes plugin
 *    config first; fall back to default formats only if the plugin folder is
 *    at vault root (privacy-safe).
 * 4. On miss → throw with did-you-mean suggestions via `suggestSimilar`.
 *
 * @param vault - The vault.
 * @param args - Exactly one of `path` or `title` should be provided. If
 *   both are set, `path` takes precedence.
 * @returns A `FileEntry` pointing at the resolved file on disk.
 * @throws {Error} If neither is set, or no note matches (with did-you-mean
 *   hints in the message), or — for a write caller — more than one note
 *   shares the basename an alias fallback resolved to.
 * @throws {VaultPathError} If `path` traverses outside the vault.
 * @example
 * ```ts
 * // By path
 * const e1 = await resolveTarget(vault, { path: "Posts/Article.md" });
 *
 * // By title (basename match)
 * const e2 = await resolveTarget(vault, { title: "Article" });
 *
 * // By periodic alias — respects user's Daily-Notes config
 * const e3 = await resolveTarget(vault, { title: "today" });
 * ```
 */
/**
 * v3.7.16 P2-13 — `opts.strictOnAmbiguousTitle` controls whether
 * title-based lookup throws when multiple notes share the basename.
 * Write callers pass `true` (silent data corruption is unacceptable);
 * read callers default `false` (single best-effort match is fine).
 *
 * v4.0.0 (external audit № 1, finding 1) — `opts.requireMarkdownTarget`
 * makes the resolver address ONLY the canonical Markdown path of the
 * requested note. Write callers pass `true`. Read callers default
 * `false` and keep the historical two-candidate behavior.
 *
 * The defect it closes: the path branch tried the BARE `path` before
 * `path + ".md"`, so with both `X` (any non-Markdown file) and `X.md`
 * present, a write caller resolved `X`, READ `X` and then handed
 * `relPath` to `vault.writeNote`, which appends `.md` when the name does
 * not already end in `.md` (`src/vault.ts` `writeNoteContent`). The write
 * therefore landed in `X.md` while the response reported `X`: the
 * pre-existing content of `X.md` was replaced by the transformed bytes
 * of `X`, and `X` itself was left untouched. No concurrency required.
 *
 * With `requireMarkdownTarget: true` the bare candidate is never
 * considered, so read and write address the same file. When only the
 * non-Markdown `X` exists, the resolution FAILS CLOSED (no stray
 * `X.md` is created out of a foreign file's bytes).
 *
 * v4.0.0 — a write caller classifies Markdown-ness exactly as
 * `Vault.writeNoteContent` does (`isMarkdownPath`): a padded name such
 * as `Trailing.md ` resolves to ITSELF, so the primitive's own
 * `Refusing to write — the target path is not canonical` refusal reaches the
 * caller instead of being preempted here. Read callers keep the historical
 * raw classification.
 *
 * L4-06 — every alias-shaped fallback (literal title, folder-less periodic
 * basename, legacy `today` / `weekly` / `monthly` alias) resolves through one
 * ambiguity rule for write callers, and a configured periodic FOLDER ends
 * resolution on a miss instead of falling through to the basename-wide legacy
 * alias. Before this, a write whose configured periodic path did not exist
 * could land in the first same-basename note anywhere in the vault.
 *
 * L4-09 — the two ALIAS fallbacks (folder-less periodic basename, legacy
 * alias) additionally resolve at the VAULT ROOT only for write callers. The
 * ambiguity rule alone still accepted a single same-named note from another
 * folder, so `frontmatter_set({ title: "today" })` could delete a key from an
 * archive note the user never configured. When the only matches live outside
 * the vault root the resolution REFUSES before any write and names them.
 * Read callers keep the historical whole-vault basename lookup.
 */
export async function resolveTarget(
  vault: Vault,
  args: { path?: string; title?: string },
  opts: { strictOnAmbiguousTitle?: boolean; requireMarkdownTarget?: boolean } = {}
): Promise<FileEntry> {
  // v4.0.0 (audit № 1, finding 1) — every entry this function hands to a
  // WRITE caller must be a Markdown path by the write primitive's own
  // classification (`isMarkdownPath`), because that is the only shape
  // `vault.writeNote` addresses verbatim (it appends `.md` to anything
  // else). Read callers are unaffected: `requireMarkdownTarget` is unset
  // for them, so this returns the entry unchanged.
  const accept = (entry: FileEntry): FileEntry => {
    if (opts.requireMarkdownTarget === true && !isMarkdownPath(entry.relPath)) {
      throw new Error(
        `Refusing to resolve "${entry.relPath}" for a write operation — it is not a Markdown note, ` +
          `so the write path would address a different file than the one that was read. ` +
          `Pass the exact path of the Markdown note you mean.`
      );
    }
    return entry;
  };
  if (args.path) {
    // Read callers keep the historical raw classification; a WRITE caller
    // classifies exactly as `Vault.writeNoteContent` does (`isMarkdownPath`),
    // so a padded Markdown name resolves to itself and is refused by the
    // primitive that owns that refusal.
    const wantsMarkdown =
      opts.requireMarkdownTarget === true ? isMarkdownPath(args.path) : args.path.toLowerCase().endsWith(".md");
    const markdownCandidate = wantsMarkdown ? args.path : `${args.path}.md`;
    // v4.0.0 (audit № 1, finding 1) — a write caller must never fall back
    // to a non-Markdown file: the write path would address a different
    // file than the one that was read. Read callers keep both candidates.
    const candidates =
      opts.requireMarkdownTarget === true
        ? [markdownCandidate]
        : wantsMarkdown
          ? [args.path]
          : [args.path, markdownCandidate];
    let lastErr: unknown;
    for (const candidate of candidates) {
      const abs = vault.resolveInside(candidate);
      try {
        const stat = await vault.stat(abs);
        // A directory stats successfully, and the bare candidate is tried first, so a
        // folder `X` used to shadow the folder note `X.md` entirely: the second
        // candidate was never reached and every caller got a FileEntry naming the
        // directory. Read tools then returned an empty result for a note that exists.
        // Skipping a non-file here lets `${path}.md` be tried, which is the whole
        // point of having two candidates.
        if (!stat.isFile) {
          lastErr = new Error(`Not a file: ${candidate}`);
          continue;
        }
        return accept({
          absPath: abs,
          relPath: vault.toRel(abs),
          basename: path.basename(abs),
          mtimeMs: stat.mtimeMs
        });
      } catch (err) {
        lastErr = err;
      }
    }
    // v4.0.0 (audit № 1, finding 1) — a write caller that asked for `X`
    // while only the non-Markdown `X` exists must fail closed with an
    // explanation, not with a generic "not found": the old two-candidate
    // walk resolved `X`, and the subsequent write created `X.md` out of a
    // foreign file's bytes.
    if (opts.requireMarkdownTarget === true && !wantsMarkdown) {
      const bare = await vault.stat(vault.resolveInside(args.path)).then(
        (stat) => stat,
        () => null
      );
      if (bare?.isFile) {
        // A padded name is refused by the write primitive before it would ever
        // address `markdownCandidate`, so this refusal must not claim that
        // address: it reports only what the resolver established itself.
        if (args.path !== args.path.trim()) {
          throw new Error(
            `Refusing to resolve "${args.path}" for a write operation — it is not a Markdown note, ` +
              `and this request has no Markdown target. ` +
              `Pass the exact path of the Markdown note you mean.`
          );
        }
        throw new Error(
          `Refusing to resolve "${args.path}" for a write operation — it is not a Markdown note. ` +
            `The write path addresses "${markdownCandidate}" instead, so writing here would read one file ` +
            `and write another. Pass the exact path of the Markdown note you mean.`
        );
      }
    }
    const suggestions = await suggestSimilar(vault, args.path);
    const hint = suggestions.length ? `. Did you mean: ${suggestions.join(", ")}?` : "";
    throw lastErr instanceof Error
      ? new Error(`${lastErr.message}${hint}`)
      : new Error(`Note not found: ${args.path}${hint}`);
  }
  if (args.title) {
    // v3.7.16 P2-13 — fail loud on ambiguity FOR WRITE CALLERS ONLY.
    // Pre-3.7.16 `findByTitle` returned the first walk-order match,
    // so write operations against (e.g.) "Daily" silently mutated
    // whichever of `Work/Daily.md` / `Personal/Daily.md` came first.
    // Read callers (`read_note`, `get_outbound_links`, etc.) keep the
    // permissive behavior because they don't mutate — returning a
    // single best-effort match is what users expect for read APIs.
    // Write callers pass `opts.strictOnAmbiguousTitle: true`.
    // L4-06 — the same ambiguity rule now governs EVERY alias-shaped fallback
    // below, not only this literal branch.
    const strictTitle = opts.strictOnAmbiguousTitle === true;
    // L4-09 — a WRITE alias that finds its only same-named notes OUTSIDE the
    // vault root must end in a refusal, not in a write to one of them. The
    // matches are collected here and reported once every fallback has run.
    const foreignAliasMatches = new Map<string, FileEntry>();
    const literal = await (strictTitle ? findWriteTargetByTitle(vault, args.title) : vault.findByTitle(args.title));
    if (literal) return accept(literal);
    // v1.10: try the user's Daily / Periodic Notes plugin config first. The
    // user may have configured `Daily Notes/YYYY-MM-DD` or a custom format —
    // honor that before the v0.11 hard-coded defaults.
    const periodicConfig = await vault.getPeriodicConfig();
    const periodicResolved = resolvePeriodicNoteName(args.title, periodicConfig);
    // L4-06 — a configured periodic FOLDER ends resolution on a miss. The
    // legacy alias below resolves by BASENAME anywhere in the vault, which is
    // the very hazard the v2.0.0-beta.2 P1 fix closed for the basename
    // fallback: it would hand a write (or a read) a note the user never
    // configured, and a write caller would then mutate that foreign note.
    let periodicFolderConfigured = false;
    if (periodicResolved) {
      // The user's config produced a vault-relative path stem. Look it up by
      // path (with .md appended); if THAT misses, fall back to basename match
      // for users whose plugin folder is empty (vault-root files).
      try {
        const tryPath = `${periodicResolved.relPath}.md`;
        const abs = vault.resolveInside(tryPath);
        const stat = await vault.stat(abs);
        return accept({
          absPath: abs,
          relPath: vault.toRel(abs),
          basename: path.basename(abs),
          mtimeMs: stat.mtimeMs
        });
      } catch (err) {
        // v1.11.1: surface exclusion errors instead of masking them as
        // "not found". The path-based lookup above already does this via
        // lastErr — keep both codepaths consistent. Exclusion errors come
        // from a user's own --read-paths / --exclude-glob config, so they
        // deserve a clear "excluded" message rather than silent fallthrough
        // to the legacy alias resolver (which won't help anyway).
        if (err instanceof Error && err.message.includes("excluded by ")) {
          throw err;
        }
        // Fall through to basename match on ENOENT-class errors only.
      }
      // v2.0.0-beta.2 P1 fix: only fall through to basename match if the
      // user's periodic config produces a folder-less stem (i.e., they keep
      // periodic notes at the vault root). If they configured a specific
      // folder, returning a same-basename note from a DIFFERENT folder is a
      // privacy/correctness hazard — silently redirects "today" to a note
      // the user never configured. The architecture audit (P1-4) traced an
      // exploit: with `--exclude-glob 'Daily Notes/**'` set AND a Public/
      // file named `2026-05-08.md`, basename match would surface that
      // unrelated note as "today".
      const periodicHasFolder = periodicResolved.relPath.includes("/");
      if (periodicHasFolder) {
        periodicFolderConfigured = true;
      } else if (strictTitle) {
        // L4-09 — a folder-less configuration means the note belongs at the
        // vault root, so the basename fallback resolves there and nowhere else.
        const basenameTitle = path.basename(periodicResolved.relPath);
        const aliasLookup = await findWriteAliasTargetAtRoot(vault, basenameTitle);
        if (aliasLookup.entry) return accept(aliasLookup.entry);
        for (const entry of aliasLookup.foreign) foreignAliasMatches.set(entry.relPath, entry);
      } else {
        const basenameTitle = path.basename(periodicResolved.relPath);
        const basenameMatch = await vault.findByTitle(basenameTitle);
        if (basenameMatch) return accept(basenameMatch);
      }
    }
    // Last-resort: legacy v0.11 hard-coded alias resolver, in case the user
    // has neither plugin configured but expects the default formats to work.
    if (!periodicFolderConfigured) {
      const aliased = resolvePeriodicAlias(args.title);
      if (aliased) {
        if (strictTitle) {
          // L4-09 — same rule as the basename fallback above: vault root only.
          const aliasLookup = await findWriteAliasTargetAtRoot(vault, aliased);
          if (aliasLookup.entry) return accept(aliasLookup.entry);
          for (const entry of aliasLookup.foreign) foreignAliasMatches.set(entry.relPath, entry);
        } else {
          const aliasMatch = await vault.findByTitle(aliased);
          if (aliasMatch) return accept(aliasMatch);
        }
      }
    }
    if (strictTitle && foreignAliasMatches.size > 0) {
      throw new Error(periodicAliasForeignRefusal(args.title, [...foreignAliasMatches.values()]));
    }
    const suggestions = await suggestSimilar(vault, args.title);
    const hint = suggestions.length ? `. Did you mean: ${suggestions.join(", ")}?` : "";
    const aliasHint = periodicResolved ? ` (also tried periodic alias "${periodicResolved.relPath}")` : "";
    throw new Error(`No note found with title: ${args.title}${aliasHint}${hint}`);
  }
  throw new Error("Either path or title is required");
}
