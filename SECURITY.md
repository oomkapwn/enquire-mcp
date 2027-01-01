# Security policy

## Reporting a vulnerability

If you've found a security issue in enquire, **please don't open a public GitHub issue**. You have two equally-valid private channels:

1. **Preferred — GitHub Private Vulnerability Reporting.** Open a [private security advisory](https://github.com/oomkapwn/enquire-mcp/security/advisories/new) directly on the repo. GitHub keeps the report private until you and I jointly publish it; collaboration on the fix happens in the same advisory thread.
2. **Fallback — email.** `oomkapwn@gmail.com` with subject `enquire security`. Include a reproducer if you have one — vault layout, exact CLI flags, the operation that triggered the issue.

Either channel: expect an acknowledgement within **72 hours**. I work on a fix in private, cut a patch release, and then publicly disclose with credit (or anonymously, your call).

## Privacy policy

Effective **2026-07-30**.

enquire is local-first software, not a hosted service. The project operates no
user accounts, telemetry, analytics collector, or hosted vault backend. The
selected vault and each request are processed on the machine where enquire is
running.

- **Serve-time network boundary.** `serve` and `serve-http` initiate zero
  outbound HTTP calls. enquire returns requested context to the MCP client you
  connect, so that client is a separate trust boundary: a cloud-hosted client
  may process or retain returned note/PDF content under its own privacy policy,
  and an HTTP tunnel or reverse proxy can observe traffic unless it is
  appropriately secured. “Local-first” describes enquire's processing; it
  does not turn a connected cloud client into a local one.
- **Explicit downloads.** `install-model`, `build-embeddings`, and `setup` may
  explicitly download model weights from Hugging Face. A hybrid-tier
  `first-run --apply` orchestrates those same explicit acquisition steps.
  `install-ocr-lang` downloads a selected Tesseract language pack from the
  `tesseract-ocr/tessdata_fast` GitHub repository. Runtime/read commands do not
  silently acquire those assets; missing local assets fail closed with an
  installation hint.
- **Local data at rest.** Depending on enabled options, enquire can store a
  parsed-note cache, a content-bearing FTS5 index, an embedding database,
  HNSW sidecars, and an opt-in feedback file in the local cache directory.
  Since FTS schema v7 (the current schema is v8, with the same physical
  shape) that index holds a SECOND copy of the chunk text for every chunk
  containing a compound identifier, in its `chunk_parts` table;
  both copies live inside the same `.fts5.db` file that `clear-index` removes
  whole, so the erasure surface is unchanged.
  An incomplete cancelled rename can also preserve exact pre-rename file bytes
  inside the vault under `.enquire-rollback/<random-namespace>/`.
  An unconfirmed append can preserve its submitted bytes there too. The original
  note passes both visibility checks before the write. `saveAdmittedRecovery`
  uses the same hidden sink, not the new occupant, to save those bytes. The
  public path policy excludes dot-prefixed components before user filters;
  the same rule applies to the index walks and watcher. This is not encryption:
  local users, backup tools and sync clients may still access the copy.
  The detailed sections below document their contents, permissions, and threat
  boundaries. Treat the cache, FTS5, embedding, HNSW, feedback, and rollback
  recovery artifacts with the same sensitivity as the vault.
- **Retention and erasure.** `clear-cache --vault <path>` removes the parsed-note
  cache namespace selected for the requested vault. `clear-index --vault <path>` removes the corresponding FTS5
  database plus WAL/SHM/rollback-journal sidecars. `clear-embeddings --vault <path>` removes its
  embedding database, WAL/SHM/rollback-journal files, HNSW sidecars, and the exact
  watcher-startup interlock after a strict shape preflight. Feedback is
  intentionally preserved by `clear-cache`; `prune --vault <vault-to-keep>`
  is dry-run by default and, with `--yes`, removes entries in Enquire's reserved
  artifact-name families (including feedback) for **other** legacy hash stems
  while keeping the named vault's stem. Here “current” and “other” are routing
  labels, not collision-proof vault identities: the default basename contains
  only the first 12 hex characters of SHA-1 over the vault path. An accidental
  cross-root collision can therefore share one default namespace; a deliberate
  same-account collision is inside the local-filesystem trust boundary. Preview
  `prune` output before `--yes`. Name recognition is not creator provenance: a
  same-account process that deliberately plants an exact reserved name is inside
  that same boundary. A noncanonical native
  spelling is admitted only when a canonical-parent snapshot contains at most
  one supplied spelling and BigInt device/inode proves it is the expected
  directory entry; a distinct folded entry refuses planning. None of these
  commands recursively deletes arbitrary files. None of `clear-cache`,
  `clear-index`, `clear-embeddings`, or `prune` removes vault-local
  `.enquire-rollback/` snapshots: after inspecting and recovering any needed
  bytes with ordinary filesystem tools, the vault operator must delete that
  hidden directory manually. Stop every write-enabled enquire process for that
  vault before inspection and purge; otherwise a concurrent cancelled rename
  can create a fresh namespace while the directory is being removed.
- **Plain-file publication and read boundary.** Parse-cache, feedback, and HNSW pointer/
  generation writes reserve unpredictable exclusive temp entries, validate held
  BigInt inode identities, apply `0600`, fsync the file, and rename the leaf.
  This prevents pre-planted deterministic-temp/final-symlink target writes and
  torn named files while the parent, path components, reserved entries, and
  staged-inode contents remain stable. Existing/custom parents remain
  operator-managed; active same-account entry/content tampering between
  validation, hashing, and rename/unlink is not an `openat`-style guarantee.
  Parent directories are not fsync'd, so power-loss durability is also not claimed.
  Parse-cache, feedback, and HNSW metadata content is read through a non-symlink
  regular-file descriptor whose identity, size, and timestamps must remain stable
  through the read; symlink and FIFO/socket leaves are refused rather than followed
  or blocked on. The parse cache uses its configured disk-cache limit, feedback
  applies 64 MiB on both publication and reopen, and compact HNSW format-4
  pointer metadata applies 64 KiB on both publication and every current-pointer read.
- **Filters are not retroactive erasure.** `--exclude-glob` and `--read-paths`
  immediately hide filtered content from tool results, but copies created
  before the filter can remain in local cache/index artifacts. Clear the
  applicable cache, FTS5, and embedding/HNSW stores, then rebuild with the
  filter in place.
- **Rollback recovery is a narrow internal sink.** With `--enable-write`, if
  cancellation compensation cannot put a pre-rename source, destination, or
  rewritten-file snapshot back on its public path — because doing so is unsafe
  or because the restore itself fails — enquire attempts to write its
  exact raw bytes to
  `<vault>/.enquire-rollback/<128-bit-random-namespace>/<original-basename>`.
  A basename the write path cannot address (leading or trailing whitespace) is
  percent-encoded in that path, and an encoded name that would overflow a path
  component is shortened to a bounded ASCII prefix plus `--<the first 16 hex
  characters of the SHA-256 of the full original basename>`, so the copy stays
  addressable and stays bound to its source. That shortened name is not promised
  to decode back to the original one; the failure entry names both the original
  snapshot path and the stored copy, and the bytes are unchanged. Every other
  basename is stored unchanged, so a name that itself contains a percent-escape
  keeps that escape literally and must not be decoded to be recovered.
  The original source/destination path must pass the ordinary lexical and
  canonical visibility checks. After that admission, the derived hidden path
  deliberately does not reapply `--read-paths` or `--exclude-glob`: those
  filters describe the public note surface and must not cause rollback bytes
  to be discarded. The built-in hidden-path policy still prevents MCP tools
  from reading the recovery copy. New recovery root/namespace directories
  request mode `0700` (subject to a more restrictive umask), each namespace
  and leaf is created exclusively, and symlinked/non-directory recovery roots
  are refused. Successfully written recovery snapshots are append-only, are
  not automatically restored, and persist until the operator
  inspects/recovers them out of band and manually purges
  `.enquire-rollback/`. A disk, permission, or unsafe-root failure is reported
  as `NOT recoverable` without a recovery path; the operation does not claim
  that those bytes were saved. Stop every write-enabled enquire process for
  that vault before inspection and purge so no concurrent cancellation can
  publish a new namespace during removal.
- **Third parties.** GitHub Release asset distribution, Hugging Face model
  acquisition, the Tesseract language-pack repository, any connected MCP
  client, and any tunnel/proxy are independent services governed by their own
  privacy terms.

Privacy or security questions can use the same private channels above:
[GitHub Private Vulnerability Reporting](https://github.com/oomkapwn/enquire-mcp/security/advisories/new)
or `oomkapwn@gmail.com`.

## Scope

In scope:
- Path traversal, symlink-escape, or any way to read/write files outside the configured vault root
- Resource exhaustion (DoS) via crafted markdown, frontmatter, or DQL input
- Unintended code execution via YAML, regex, or input parsing
- Cache or memory issues that grow unbounded under attacker-controlled input

Out of scope (won't accept reports):
- Behavior controlled by `--enable-write` — yes, write tools can write notes; that's the point. Reports here need to show writes outside the vault or other privilege escalation.
- Issues that require a malicious MCP client (the client is the trusted party; if it's compromised, all bets are off).
- Vulnerabilities in dependencies — please report those upstream first.

## Supported versions

Only the latest minor release receives security patches. We bump the patch version for security fixes and call them out clearly in [CHANGELOG.md](./CHANGELOG.md).

## Hardening already in place

- Realpath-based check on every read and write target — symlinks inside the vault that resolve outside are rejected.
- Walker skips symlinks entirely.
- Default 5 MB cap on any single file read or write (configurable via `--max-file-bytes`). Persistent-cache load enforces the same per-entry cap.
- Bounded parsed-note cache (default 1024 entries, LRU eviction). Persistent cache file is bounded at 50 MB by default.
- Read-only by default; write tools require an explicit CLI flag.
- YAML parsed via `js-yaml@5` `load` (YAML 1.2 core schema, safe-by-default — no `!!js/function`, no merge-key resolution) — no code execution.
- DQL parser respects quoted strings; no shell, no `eval`, no template expansion. Empty `OR`/`AND` groups and empty `FROM #` / `FROM ""` are rejected to prevent silently-overbroad queries.
- An append verifies the physical identity of its target, not only the requested name: after symlink resolution and before the content-bearing write, `Vault.appendNote` refuses when the resolved target is not a Markdown path, so Markdown cannot be appended through a `Link.md` alias into the file that alias points at.

## Persistent cache: privacy posture

When `--persistent-cache` is enabled, full note bodies are written to a JSON file under `~/Library/Caches/enquire/` (macOS) or `~/.cache/enquire/` (Linux).

- Each cache generation is written through an exclusive unpredictable sibling, mode **`0600`** is applied before rename, and the published leaf is never chmod'd. A missing parent is requested with recursive mode **`0700`** mkdir, subject to a more-restrictive umask; an existing/custom parent is never path-chmod'd. The stable-entry/content and parent-fsync limits above apply.
- Cache content is rejected at load if its `root` field doesn't match the current vault realpath. This is a foreign-payload admission guard, not collision-proof file ownership: the legacy 12-hex SHA-1 default basename can route different roots to the same path and does not bind a later erasure operation to one root.
- Cache file is rejected if its declared `version` doesn't match the current schema version.
- Deleted notes: on load, entries whose source file no longer exists are dropped from memory AND the cache is marked dirty so the next save rewrites the file without those entries.
- Hidden/reserved paths: legacy or crafted entries outside the public vault surface are dropped on load, omitted again on save, and removed from the next persisted snapshot.
- Manual purge: `enquire-mcp clear-cache --vault <path>` deletes the admitted `.json` cache file plus recognized legacy/generated publisher leftovers.
- **Caveat:** anyone with read access to your user account can read the cache file. If your threat model includes other local users on the same machine, do not use `--persistent-cache`.

## Built-in hidden/reserved path boundary

Hidden and reserved path segments are never part of enquire-mcp's public vault surface, even when neither `--read-paths` nor `--exclude-glob` is configured. The central `restrictedVaultPathReason()` policy blocks any dot-prefixed segment plus `.obsidian`, `.git`, `.trash`, `node_modules`, `.DS_Store`, and `Thumbs.db` at every depth. Reserved names are compared case-insensitively and after folding Windows-equivalent trailing dots/spaces; mixed path separators are normalized. Ordinary dotted names such as `Project.v2/note.v2.md` remain visible.

- **One public-surface policy, all public funnels.** `Vault.isExcluded()`
  composes the built-in boundary with user filters. Walkers, explicit folder
  lists, direct text/binary/stat reads, ordinary create/append/rename writes,
  persistent cache, watcher admission, persistent-index result filters, and
  resources therefore share one public-surface verdict instead of maintaining
  separate skip lists. The rollback-recovery sink documented above is the
  narrow internal exception: its original snapshot path must pass that verdict,
  while its derived intrinsically hidden storage path bypasses user filters so
  an incomplete cancellation does not discard already-admitted bytes.
- **Lexical and physical identities are checked.** Direct paths and writes are checked before filesystem resolution and again after canonical `realpath`, blocking both a hidden alias to a visible target and a visible alias to a hidden target. A hidden missing path is refused before an existence lookup. Create, append and rename paths repeat physical admission before their content-bearing write or move step.
- **Persisted search evidence is re-admitted live.** Bounded final FTS5, embedding and hybrid candidates must still name present, publicly admitted regular files whose live mtime and durable per-source store revision match the receipt selected with the stored bytes. Quarantined, orphaned, invalid-kind and mismatched rows fail closed. A chunk URI applies the same terminal rule before returning indexed bytes; failures use the same not-found framing as a missing chunk. Low-level FTS/Embed receipt APIs expose the authority tuple for callers that own a `Vault`; their legacy methods and HNSW sidecar previews remain receipt-free, and sidecar preview metadata is never MCP egress authority.
- **Aggregate index counters are physical health metadata.** Existing `total_chunks` / `total_files` fields describe the persisted database and can include stale filtered rows until the index is rebuilt. They expose no path or content, but deployments that treat even aggregate stale-row counts as sensitive should rebuild after changing visibility policy.
- **Upgrade cleanup is explicit.** Runtime admission blocks stale hidden/reserved rows from tool output, but older FTS5, EmbedDb, HNSW, and parse-cache bytes are not retroactively erased merely by upgrading. Run the documented `clear-index`, `clear-embeddings`, and `clear-cache` flows, then rebuild under the new policy when at-rest removal is required.
- **Watcher deletion still purges.** Hidden/reserved add and change events cannot enter FTS5, EmbedDb, or HNSW. An exact unlink that reaches the handler is allowed through the early admission gate so stale derived rows can be deleted.
- **Narrow internal exception.** The Periodic Notes resolver may read exactly the two regular configuration files documented below. Their physical identities must equal those exact paths, so symlinked parents/leaves fail soft to defaults. The reads still obey the user's explicit `--read-paths` / `--exclude-glob` policy; no other `.obsidian` path is admitted publicly.
- **Same-account filesystem writers are trusted.** These checks reject client-chosen paths and stable aliases; they are not an `openat`-style transaction against another local process swapping or moving path components between syscalls. A process that can already mutate the user's vault is inside the filesystem trust boundary. Since 4.0.0 a rollback-safe batch tool verifies the exact bytes it expects at a target before it overwrites that target — the bytes its plan read for a forward rewrite, the bytes the operation itself published for a compensating restore — and refuses, writing nothing to that target, when another process changed the file in between (`src/tools/write.ts`: `assertSnapshotStillCurrent` and `restoreNoteSnapshots`); a withheld restore keeps its snapshot bytes under `.enquire-rollback/` instead of overwriting the intervening save. `obsidian_frontmatter_set` and `obsidian_chat_thread_append` apply the same verification before they replace a document they read once, and a target that is not valid UTF-8 is refused with that reason named — such a file can never re-encode to the bytes the plan read, so rewriting it would change its bytes. What a committed snapshot expects at its path is kept as the SHA-256 digest of the bytes this operation published, never as a second copy of them, and a path this operation vacated is recreated with an exclusive create, so an occupant that appears after the vacancy check is refused rather than overwritten. One consequence of that boundary is still accepted rather than fixed: the two-step rename can delete a newer version of the source file that another process wrote after the rename started, and the verification itself leaves the window between the check and the write. Do not run a rollback-safe batch tool (`obsidian_rename_note`, `obsidian_replace_in_notes`, `obsidian_archive_note`) against files another process is writing at the same moment.

## `--read-paths`: strict-allowlist posture

`--read-paths` (added v1.6.0) is a **denylist's complement** — when set, ONLY paths matching one of the glob patterns are visible to any tool. Same glob grammar as `--exclude-glob` (`*`, `**`, `?`), but not the same case comparison — the allowlist stays case-sensitive while the denylist folds case (see below). Repeatable. **`**` is not segment-bounded:** the matcher (`src/wildcard-match.ts`, `compileGlobTokens` + `matchWildcardTokens`) turns `**` into a token that matches any run of characters *including* `/` and the empty string, and consumes one trailing `/` after it, so `**/Public/**` also matches `NotPublic/secret.md` — the `Public` in the pattern is not required to be a whole path segment. `*` and `?` never cross `/`. To keep an allowlist inside one directory, anchor the pattern at that directory (`Public/**`) instead of prefixing it with `**/`, and check the boundary on real paths before relying on it; on the denylist side the same pattern over-matches and therefore hides more than intended rather than exposing more. This boundary is deliberate and unchanged: narrowing `**` would silently shrink every existing `--read-paths` / `--exclude-glob` configuration.

Threat model: an attacker-controlled MCP client tries to read a path the user hasn't whitelisted. Mitigations:

- **`Vault.isExcluded()` enforces both flags after the built-in hidden/reserved boundary.** A path must be intrinsically public, match the allowlist, AND not match any exclude pattern. The same predicate gates `listMarkdown()`, `listFilesByExtension()`, `resolveSafePath()` (so `readNote`, `readBinaryFile`, and ordinary write paths all respect it). Rollback recovery first applies this predicate to the original snapshot path, then uses the internal hidden-sink exception documented above.
- **Watcher-aware (defense-in-depth).** When `--watch` is enabled, file events for paths outside the allowlist are dropped at the chokidar `ignored` predicate — the watcher never even sees writes to private folders. Since v3.10.0-rc.20 the watcher's per-file `handle()` ALSO re-checks `isExcluded()` before any index/embed work, so a filtered note can't be indexed even if an event reaches the handler by another path.
- **Error-message distinguishes the two filters.** When a tool tries to read a path that's blocked, the error says either `"--read-paths allowlist (path doesn't match any allow-glob)"` or `"--exclude-glob denylist"` — so users can tell which flag rejected the path.
- **Canonical Unicode form on both sides; the denylist also folds case.** The pattern and the vault-relative path are normalized to NFC before they are compared (`src/vault.ts`: `compileGlob`), so a directory whose name is stored decomposed (NFD) matches a composed (NFC) pattern and vice versa, whatever Unicode form the filesystem returns. `--exclude-glob` additionally folds case on both sides — `String.prototype.toLowerCase()` per code point, after the normalization — so `--exclude-glob "personal/**"` hides `Personal/Inbox/x.md`, the spelling a case-insensitive volume resolves to the same directory. That fold is not Unicode full case folding: a character whose full case folding differs from its lowercase mapping (the long s, the micro sign, the Greek final sigma) still does not match, so write the pattern in the spelling the volume stores. `--read-paths` keeps the case-sensitive comparison: an allowlist pattern that differs only by case admits nothing, so that direction stays fail-closed. Neither normalization strips diacritics, and DQL `LIKE` (`src/dql.ts`), the other consumer of the shared matcher, is unchanged.
- **`doctor` reports a pattern that matches nothing, when it can enumerate the vault.** A configured `--exclude-glob` / `--read-paths` pattern that matches no markdown note — or an allowlist pattern whose every matching markdown note is excluded by `--exclude-glob` — is reported by `enquire-mcp doctor` as the advisory `privacy:unmatched-patterns` warning. The check never changes readiness; it is absent when no filter is configured, when the filter configuration is invalid, or when the vault is unreadable, and it reports `unverified` instead of a warning when the unfiltered markdown inventory cannot be enumerated (`src/doctor.ts`).
- **No silent degradation.** If `--read-paths` is set and zero paths match, `listMarkdown()` returns `[]` and tools return empty results rather than falling back to "everything is visible."
- **Not retroactive for content already at rest.** `--exclude-glob` / `--read-paths` are applied at the read/index/search boundary, so adding a filter immediately hides matching notes from all tool results (the same `isExcluded()` predicate gates search, read, and the walker). But a filter added *after* a note was already indexed does NOT erase the copy already written to disk — the note's chunk text persists in the `.fts5.db` and the `.embed.db` `text_preview` (+ `.hnsw.meta.json` sidecar) until you rebuild. To purge already-indexed content, run `enquire-mcp clear-index` and/or `enquire-mcp clear-embeddings` (and `clear-cache` for the parse cache), then re-run `build-embeddings` with the filter in place. Treat privacy filters as "do not index going forward," not "retroactively erase."

## v1.5+ read tools: read-only safety

Tools added in v1.5 (`obsidian_lint_wiki`, `obsidian_open_questions`, `obsidian_paper_audit`), v1.6 (`obsidian_find_path`, `obsidian_open_in_ui`), v1.7 (`obsidian_list_canvases`, `obsidian_read_canvas`), and v1.8 (`obsidian_semantic_search`) are all **read-only**. They never call any write path; they only consume the existing parse / wikilink / FTS5 surfaces.

Specific notes:

- **`obsidian_read_canvas`** uses `Vault.readBinaryFile()`, which goes through the same `resolveSafePath()` + `assertSize()` chain as `readNote`. Path traversal, symlink-escape, and the `--max-file-bytes` cap all apply. The cap is **shared with markdown** (so a `--max-file-bytes 1000000` setting limits both `.md` and `.canvas` files); operators wanting separate limits should split via folder filters or run separate enquire instances.
- **`obsidian_open_in_ui`** emits an `obsidian://open?vault=&file=` URI — pure URI emission, no fs/network side effect. The vault name is the leaf folder of `vault.root`; if a user runs Obsidian under a different vault name, the URI may fail to resolve in the desktop app, but no privilege escalation is possible.
- **`obsidian_semantic_search`** memoizes the TF-IDF index in a per-vault `WeakMap` (in-process only; never written to disk). The index rebuilds when `listMarkdown()` returns a different paths-or-mtimes set, so cache invalidation tracks vault edits.
- **`obsidian_lint_wiki`** + **`obsidian_open_questions`** + **`obsidian_paper_audit`** scan note bodies via `parsed.body` (frontmatter stripped) — a regex match in YAML metadata can't trigger a false-positive in the body-side hygiene reports.

## `obsidian_rename_note`: atomic-rewrite posture

`obsidian_rename_note` (write tool, requires `--enable-write`) is the most privileged MCP surface — a single call mutates many files in the vault. The threat model is: an attacker-controlled MCP client invokes `rename_note` with crafted arguments to clobber files outside the vault, leak content, or leave the vault in a corrupted half-state.

Mitigations already in place:

- **Path-traversal rejected** on both `from` and `to` arguments via `vault.resolveInside()` + `vault.stat()` + `vault.renameFile()`. A `to` that escapes the vault root throws before any writes.
- **Symlink-escape rejected** — destination behind a symlink is refused at rename time.
- **`--exclude-glob` honored** — both `from` and `to` are checked against the exclude list. A rename whose source or destination matches a privacy-filtered pattern is refused.
- **Refuses overwrite by default** — `to` already exists → throws unless the caller passes `overwrite: true` explicitly.
- **Refuses `from === to`** — a same-path rename is treated as an error rather than a silent no-op.
- **Span-exact rewrite** — a backlink or self-reference is rewritten only at the exact source span the parser admitted for that link (`sourceStart` / `sourceEnd`), so matching text inside a ` ``` ` / `~~~` fence, inside an inline code span, or inside a YAML frontmatter value stays verbatim. An attacker can't smuggle a payload like `[[Foo]]` into a code block, a code span, or a frontmatter value to force unrelated bytes to be rewritten. A link to the renamed note whose span does not hold exactly that link's source text — the parser masks inline code inside a payload, so its raw text differs from the bytes on disk — refuses the whole rename before a single byte is written, instead of editing the wrong bytes or silently leaving a stale backlink behind.
- **Post-rename link resolution** — before the first write the planner resolves every admitted link against the vault as it will be after the move. A rewritten link that would resolve to a different note, and an untouched link that would start resolving to the renamed note, refuse the whole rename with the colliding destination named; a link that merely stops resolving, a link into a destination an explicit `overwrite` replaces, a link that never resolved and an ambiguity the rename does not create are left as they are.
- **Atomicity & recovery posture** — after the read-only plan, execution order
  is: (1) rewrite the source's self-references at its old path when needed,
  (2) commit the classified old→new filesystem move, then (3) rewrite
  backlink-bearing files. Precommit validation failures in step 2 restore a
  committed source rewrite before rejecting. A post-syscall/partial-move
  failure is reported as indeterminate or partially committed rather than
  labelled safe. If an ordinary backlink write fails after the move, the
  destination already exists at the new path, but some remaining backlinks can
  still name the old path; this is resumable repair work, not a transaction.
- **Cancelled-rename recovery snapshots** — if compensation cannot safely
  restore a captured source/destination snapshot without overwriting an
  ambiguous or newly occupied public path, enquire attempts the
  `.enquire-rollback/` write described above. Only a successfully written
  snapshot is preserved and gets a relative recovery path; a failed recovery
  write is reported explicitly as `NOT recoverable` with no false `saved at`
  receipt. This is operator-mediated recovery, not a transactional automatic
  restore; review and remove retained snapshots manually after resolving the
  rename. Stop every write-enabled enquire process for that vault before
  inspecting or purging the recovery namespace.
- **`dry_run: true` preview** — caller can inspect the full per-file rewrite plan before any disk mutation.

Out of scope:
- A cross-filesystem overwrite of an already-existing destination remains an
  `EXDEV` failure of the classified rename. For a destination classified as
  missing, the exclusive `link` move does fall back on `EXDEV` to
  `COPYFILE_EXCL` followed by source unlink. That copy/delete fallback is not
  atomic: a failed unlink leaves both entries and raises a partial-commit error
  instead of claiming a completed move.
- A note that contains identical literal `[[X]]` strings inside AND outside a code fence where only the outside ones should be rewritten — the parser excludes code-fenced wikilinks, so the rewrite plan contains only the admitted outside-fence spans, and each replacement is applied to exactly that span. The exported literal rewriter `rewriteOutsideCodeFences` keeps its fence and line-terminator controls for its own callers, but `obsidian_rename_note` no longer uses it.

## `--watch`: live-watcher posture

`--watch` (added v1.2.0, opt-in) registers a chokidar-backed watcher on the vault root so the parsed-note cache and the FTS5 index can stay fresh while the server is alive. Threat model: an attacker with write access to the vault filesystem is already inside the trust boundary (they can edit notes directly); the concern here is reducing the watcher's surface beyond what they could do without it.

Mitigations already in place:

- **Symlinks not followed** — `chokidar` is configured with `followSymlinks: false`, matching the vault walker. A symlink inside the vault that resolves outside the vault is invisible to the watcher.
- **`--exclude-glob` honoured at runtime** — the watcher's `ignored` predicate calls `vault.isExcluded(rel)` per file. Edits to excluded paths fire **no** cache invalidation and **no** FTS5 reindex, so a private subfolder stays private even when the watcher is on.
- **Hidden/reserved paths match the walker** — the watcher calls the same central segment classifier as direct/list/cache/search paths, so arbitrary dot paths and nested case variants cannot trigger reindex.
- **Content types are explicit** — `.md` is watched by default; `.pdf` is additionally watched only when PDF indexing is enabled. Other files such as `.txt`, `.png`, and `.canvas` do not enter the indexing pipeline.
- **Editor-debouncing** — chokidar's `awaitWriteFinish` (`stabilityThreshold: 250ms`, `pollInterval: 50ms`) collapses bursts of save events from editors like Obsidian into a single reindex per logical write. This isn't a security mitigation, but it prevents resource-exhaustion via rapid saves.
- **Bounded startup activation** — native events observed while EmbedDb/OCR/HNSW attach are coalesced by exact path and applied from final disk state only after late attachment. Admission is capped at 50,000 identities, planning/replay at four concurrent tasks, and non-quiescing activation at 16 generations. A post-ready FTS rediff plus exact path/mtime EmbedDb audit covers the ordinary `ignoreInitial` gap; byte replacement that deliberately preserves both path and mtime is outside that proof.
- **Process-restart interlock** — when a watched EmbedDb exists, startup creates an exclusive private guard directory before chokidar starts and removes it only after activation completes. A crash, overflow, non-quiescence or release failure makes every later server/embedding reader refuse that index until strict `clear-embeddings` recovery (or a manual ownership audit when the guard shape is unsafe). The guard contains only a schema version and random token, never note text or vault/note paths. It protects restart admission, not already-admitted concurrent writers or hostile same-account tampering.
- **One-generation live staging for ordinary updates** — each Markdown/PDF add or change captures device/inode/size plus nanosecond mtime/ctime, reads the source once, completes parsing/OCR/embedding work before a replacement-generation commit, and revalidates the path generation. One changed generation is retried once. A second drift keeps the previous live index state; the same condition rejects guarded activation.
- **Physical hardlink convergence (`v3.12.0-rc.27` preview)** — stable alias-consistent nonzero BigInt `dev+ino` is used only to schedule work across exact admitted paths; every path remains a separately read and validated public identity. Multi-link, missing-origin, remembered-group and unavailable-identity events use a serialized privacy-filtered inventory, with every missing origin inventorying even after the identity-only seed. Alias/path locks and carried pre-lock generation evidence force a replan if membership changes. Distinct case/NFC/NFD paths never fold, and leaf or escaping intermediate symlink/junction paths remain excluded. The inventory/plan is capped at 50,000 paths: an activation event requiring an over-limit alias plan rejects, while an ordinary live event logs the degraded boundary and preserves exact/previously-known-group reconciliation rather than leaving the event path stale.
- **Quarantine after an observed failed refresh** — successfully persisted, source-scoped FTS5/EmbedDb quarantine markers retain the previous physical rows for recovery but remove their snippets/previews from MCP egress and force a later retry even at the same mtime. A healthy reindex/upsert/delete clears the marker atomically and advances a durable source revision. A successful FTS5 → EmbedDb → HNSW commit contains no `await`; an HNSW-only diff failure disables graph persistence and routes semantic queries through current EmbedDb rows. Optional OCR remains fail-soft: when PDF.js finds no text and OCR fails, the watcher publishes the coherent PDF.js/empty generation and clears stale semantic rows rather than retaining text from an older PDF.
- **Cleanup on shutdown** — `SIGINT`/`SIGTERM`/`beforeExit` close chokidar, reject a pending readiness wait, drain the identity seed plus accepted activation/live work, and propagate activation failure instead of reporting false success.

Out of scope:
- Timing-side-channel: `--exclude-glob` filtering happens AFTER chokidar's stat call, so an external observer with read access to system call timing could in principle infer that *some* event fired even for excluded paths. Acceptable — anyone with that level of system access already controls the vault.
- Cross-store crash atomicity: FTS5, EmbedDb and HNSW remain independent stores without one durable rollback journal. Source-scoped quarantine prevents a surviving process from querying a persisted sink-mutation mismatch for that path, but it does not undo already-written bytes or make a mid-commit process crash atomic; restart reconciliation/rebuild is the recovery boundary.
- Cross-store query snapshots: after all asynchronous ranking and live-file checks, each participating SQLite store validates its receipts in one synchronous read snapshot. FTS5 and EmbedDb snapshots are sequential rather than one cross-database transaction; arbitrary external multi-process cross-store atomicity is outside this contract.
- Quarantine persistence failure: if SQLite refuses the marker itself (for example, disk-full or persistent lock failure), the current bounded implementation logs the error but has no approved route-wide fail-stop latch. Equal-mtime retained rows can therefore remain eligible until a later refresh successfully records quarantine or commits/deletes a new generation; restart alone is not sufficient. Deployments requiring a stronger policy should stop the server on such storage errors.
- Pre-loop and incomplete-alias failures: a PDF inventory/module-load failure before a per-source loop, or terminal hardlink reconciliation without a complete alias inventory, cannot always identify every affected source to quarantine. A route/group fail-stop policy for these cases remains pending explicit operational approval.
- No-event content identity: startup reconciliation uses exact path + mtime for the ordinary blind spot. A byte replacement deliberately preserving that evidence across a crash requires a stronger durable/content identity.
- Unadmitted hardlink events: rc.27 converges aliases discovered after an admitted Markdown/PDF event. A write whose only watcher event is emitted through an outside-vault, privacy-filtered, skipped-directory or unsupported-extension alias is intentionally invisible and cannot trigger in-vault refresh.
- Inventory cap: above the configured 50,000-path bound, an ordinary live event reconciles only its exact and previously-known group. Unobserved aliases require raising the bound and restarting/reconciling; guarded startup never releases its interlock around an over-limit activation.
- Same-account path ABA: live staging uses `lstat(path)` → read(path) → `lstat(path)`, not one descriptor held across the read. A writer that deliberately swaps A → B only for the read and restores an indistinguishable A tuple before final validation is outside the proof. Ordinary atomic replacement without that deliberate restoration is detected.

## Periodic-Notes plugin config: disk-read posture

The periodic-alias resolver inside `obsidian_read_note` / `obsidian_append_to_note` etc. (added v1.10.0) lazily reads **two files** under the vault's `.obsidian/` directory at first use:

1. `.obsidian/daily-notes.json` — the core Daily Notes plugin's settings.
2. `.obsidian/plugins/periodic-notes/data.json` — the community Periodic Notes plugin's settings.

Posture:

- **Reads only.** Both files are opened with `fs.readFile` and parsed via `JSON.parse`; the resolver never writes back. A missing or malformed file falls through to the v0.11 hard-coded defaults — never throws, and no stderr diagnostic is emitted.
- **Inside the vault root.** Both paths live under the vault root the user already exposed. No new filesystem surface is introduced.
- **No `.obsidian/` listing.** The central hidden/reserved segment policy hides everything else under that folder; only those two specific files are read by-name through the private config path.
- **Cached for the process lifetime.** The first call populates `Vault.periodicConfig` and subsequent calls return that snapshot — restart the server after editing the plugin config.
- **No string interpolation.** The `format` string from the plugin config feeds a fixed Moment.js token table (`YYYY`, `MMM`, `Do`, …) and bracket-escaped literals; there's no `eval` or template path that could turn user-provided format text into code execution.
- **Write callers resolve an alias at the vault root only.** When the configured periodic path does not exist and the plugin config names no folder, the folder-less basename fallback and the legacy alias resolve to a vault-root note only: a single same-named note elsewhere is refused with that note named, and several matches with none at the root raise the existing ambiguity refusal. Read callers keep the whole-vault basename lookup.
- **`--read-paths` allowlist now consistent.** v1.11.1 surfaces "excluded by --read-paths / --exclude-glob" errors from the periodic-alias path lookup the same way as the path-based lookup. Pre-1.11.1, exclusion errors were silently caught and the resolver fell through to the legacy basename matcher — which could surface a different (visible) note with a colliding basename. v1.11.1 re-throws exclusion errors, so the agent gets a clear refusal instead.

## `--enabled-tools` / `--disabled-tools`: per-tool gating posture

`--disabled-tools` (added v1.10.0) and `--enabled-tools` (added v1.11.0) both gate which MCP tools the server registers. Since `3.12.0-rc.31`, a project-owned composition adapter intercepts registration without overwriting the SDK server instance:

- **`--disabled-tools` is a denylist.** Repeatable flag that takes one or more space-separated tool names (`--disabled-tools obsidian_search obsidian_read_note`); matching tools are skipped at registration time. Useful for surface-area reduction without forking.
- **`--enabled-tools` is an allowlist.** Repeatable flag with the same space-separated form; ONLY listed tools are registered. Combined with `--disabled-tools`, both predicates apply (a tool must be in the allowlist AND not in the denylist).
- **A comma-separated value is one name, not a list.** Both flags are parsed as variadic arguments, so `--disabled-tools a,b` registers the single name `a,b`, which matches no tool and is reported by the warning below.
- **Unknown names are reported, not rejected.** After every tool is registered, each name that matched nothing writes a stderr warning (`did not match any tool`, with the registered names as a hint) once per process — at boot for stdio, on the first session build for HTTP; the server still starts and the unknown name is otherwise ignored.
- **Write-tool gating composes with `--enable-write`.** Disabling `obsidian_create_note` while leaving `obsidian_replace_in_notes` enabled is a valid configuration; the gate is independent of the global write flag.
- **Posture is "fail closed".** Tools blocked at registration time never appear in `tools/list` and a `tools/call` against a gated name returns a clean MCP-protocol error from the SDK — there's no codepath where a disabled tool can still execute.

## ML embeddings (v2.0): networked-download + cache posture

The `obsidian_embeddings_search` tool plus the `install-model` and `build-embeddings` subcommands (added v2.0.0-alpha.0) introduce two new surfaces with networked / on-disk implications:

### Model download (`install-model`)

- **Explicit, opt-in model acquisition.** `enquire-mcp install-model [alias]`, `build-embeddings`, and `setup` are the network-enabled model paths (one-time HuggingFace downloads); a non-basic `first-run --apply` invokes those existing paths as an onboarding orchestrator. Runtime/read commands — `serve`, `serve-http`, `query`, and `eval` — call `setEmbeddingsOffline()` before search → transformers.js `env.allowRemoteModels = false`, so embedder/reranker loads use ONLY the local cache. A cache miss **fails closed** with an `install-model` hint instead of silently downloading. TF-IDF/FTS5-only operation remains local. Air-gap-safe by default. **OIA Check 4f** (`scripts/oia-walk.mjs`) enforces all four runtime call sites plus the transformers.js guard.
- **Source: HuggingFace Hub.** Model weights ship as ONNX from the `Xenova/*` org. `@huggingface/transformers` handles explicit downloads and caches them inside its installed package directory. Tiered `doctor --tier` is a v3.12 preview; `first-run` joined the stability promise in 4.0.0. Run `enquire-mcp configure --tier hybrid --vault <path>` from the selected installation and use its physically pinned setup/doctor/runtime commands; package version alone does not identify one npx installation. Doctor reports that installation's resolved cache root; legacy `~/.cache/huggingface` paths are not assumed.
- **Reusable across vaults within one installation identity.** Vaults served by the same installed package copy share its model files. A global install and a project-local/npx install can resolve to different package directories and therefore different caches; keep setup, install-model, doctor, and runtime on one exact package identity.
- **Manual purge.** Delete the exact package-local cache root reported by `doctor` to remove cached models. Global and project-local installs can resolve to different directories.

### Persistent embedding index (`build-embeddings`)

- **Best-effort 0600 chmod** on `<vault-hash>.embed.db` + WAL + SHM sidecar files after a successful admitted open where POSIX modes work; chmod failure does not replace a completed admission/bootstrap result. A missing parent is requested with recursive mode-`0700` mkdir, subject to a more-restrictive umask; an existing or explicitly selected parent is never path-chmod'd.
- **Ownership is admission, not a rebuild signal.** A populated database must identify the exact `vault_root` and embedding-store class before Enquire issues persistent PRAGMA, schema, metadata, or content changes. A foreign, missing-owner, malformed, or wrong-class store is refused; only an exact-root store may intentionally rebuild for an older supported schema or a model/dimension/quantization change. Before every disk-backed EmbedDb native open, the main/WAL/SHM/rollback-journal family is checked before dependency loading and again immediately before the constructor: every present leaf must be a singly linked regular file, and a missing main is accepted only with no sidecars. Node-`lstat`-recognized symlinks/junctions, special leaves, hardlinks, and orphan sidecars refuse. This assumes a stable parent and does not prove against a post-check entry swap or arbitrary Windows reparse tag. Refusal preserves the logical SQLite schema and committed SQL text/BLOB values, but an admitted SQLite/VFS open may still change locks, crash-recovery state, or WAL/SHM bookkeeping.
- **Configuration discovery is guidance, not write authority.** Production callers classify the configured path as `missing`, exactly schema-`empty`, exact-root `owned`, or `refused`; only the first two may select requested/default configuration, while `owned` supplies admitted stored metadata and `refused` fails generically. The hot-path embedding cache isolates entries by exact file/root tuple and main-file/WAL stat fingerprint. Cached or uncached discovery never authorizes mutation: `EmbedDb.open()` repeats admission on its own live handle and as the first action in its `IMMEDIATE` bootstrap transaction.
- **Configured persistence namespaces are exact.** Parse-cache, FTS5, embedding, feedback, and HNSW main/base paths end exactly in case-sensitive `.json`, `.fts5.db`, `.embed.db`, `.feedback.json`, and `.hnsw`, respectively; the parse-cache namespace excludes the reserved feedback and HNSW-meta JSON subclasses. Invalid spellings throw before the corresponding storage/erasure I/O, and only admitted database paths receive fail-soft diagnostic classification. This keeps mains, SQLite WAL/SHM/rollback journals, watcher guards, HNSW generations/pointers, and publisher leftovers disjoint while preserving arbitrary case in each filename stem. This is an intentional v4 compatibility boundary: arbitrary custom spellings accepted by v3 are not automatically migrated, and the exact erasers cannot safely reclaim an ambiguous pre-boundary path. Stop every enquire process, manually inspect/remove that legacy main and its sidecars, then configure a compliant replacement.
- **Caveat — the embed index stores recoverable content at rest.** The `text_preview` column of `.embed.db` stores the **raw leading text of each chunk** directly. Current compact HNSW pointers contain no paths or previews, but their native vector generations remain reversible-ish: with the same model loaded, an attacker with read access can run nearest-neighbor probes to recover note topics. Historical format-2 HNSW pointers also carried previews and remain covered by migration/erasure. Treat the `.embed.db` plus every `.hnsw.*` generation as having the same sensitivity as the `.fts5.db` (which already stores raw chunk content). If your threat model includes other local users on the same machine, do not use `--persistent-cache` / `--persistent-index` / build-embeddings. Enquire best-effort reasserts DB/WAL/SHM mode `0600`; HNSW generation/pointer mode is applied before publication. Missing parents are requested with recursive mode-`0700` mkdir subject to a more-restrictive umask; existing/custom parent modes remain operator-managed.
- **Caveat — silent token truncation.** `paraphrase-multilingual-MiniLM-L12-v2` truncates inputs at 128 tokens; `bge-small-en-v1.5` at 512. The FTS5 chunker produces ~4096-character chunks (~600-1000 tokens), so the multilingual model only sees the first 128 tokens of each chunk. This is a recall ceiling, not a security issue — but it means `obsidian_embeddings_search` may miss content in the tail of long paragraphs. Mitigation: split notes into shorter chunks, or use the `bge` model for longer-context English content. Sub-chunk-level truncation handling is a v2.1 backlog item.
- **Manual purge and interrupted-startup recovery.** `enquire-mcp clear-embeddings --vault <path>` removes the `.embed.db`, `.embed.db-wal`, `.embed.db-shm`, and `.embed.db-journal` files, the HNSW stable `.hnsw.meta.json` pointer, immutable `.hnsw.<nonce>.bin` generations, legacy fixed `.hnsw.bin`, recognized publisher temp/stage leftovers, and the token-only watcher startup interlock. Before deleting the first artifact it read-only preflights the guard and every reserved artifact shape. Recognized file/symlink leaves are unlinked without following their targets; a staging symlink, special/malformed object, ambiguous spelling, unsafe guard, or unexpected guard entry refuses recovery for manual inspection. Recoverable artifacts are then removed before the interlock, whose exact shape is revalidated and removed last. Automatic writer/search recovery guidance first performs a separate read-only ownership check: a missing database is the expected stranded-guard case, while a present database must prove the exact supported EmbedDb class and vault root; foreign, malformed, future, unreadable, or close-failing stores receive only a generic path-free error, not clear/rebuild instructions. Any permission/type/race error is loud, and cleanup never recursively deletes unexpected content. Stop every enquire process first, use a custom path ending exactly in `.embed.db`, repeat that matching `--embed-file`, and rebuild with the same model, quantization, late-chunk, privacy and PDF settings. The stable-entry/content and active same-account tampering boundary above applies to deletion too.
- **`--exclude-glob` / `--read-paths` honored.** The `build-embeddings` subcommand accepts both flags — excluded notes are never embedded, never appear in results.

### Optional-dep failure mode

- If `@huggingface/transformers` failed to install (e.g., user ran `npm install --omit=optional`, or the platform lacks ONNX runtime binaries), the embedding tools and subcommands surface a clean error message pointing the user at `npm install @huggingface/transformers` — never a cryptic module-not-found stack trace.
- Read-only / TF-IDF / FTS5 surfaces are unaffected. The server starts and serves all v1.x tools normally.

## Published dependency resolution (introduced in v3.11.7-rc.8; current at v4.0.0)

npm applies `overrides` only from the root project performing an install. The overrides in enquire's source `package.json` keep its development/release lockfile on patched transitive versions, but they are ignored when the published package is installed as somebody else's dependency. Release CI therefore audits two distinct graphs:

- **Source checkout:** production advisories at moderate+ fail without exceptions. Development advisories at high+ consult the source-only allowlist. Its sole accepted exception is `GHSA-mrhx-c7xc-m3w5` in the dev-only zod 3.25.76 copy the MCPB packaging tool requires; its rationale and removal condition are recorded in `scripts/check-audit.mjs`. It does not waive a production or published-consumer advisory.
- **Published consumer:** CI packs the actual npm tarball with scripts disabled, uses that artifact as a file dependency in a clean temporary root with no overrides, resolves a lockfile from scratch without running lifecycle scripts, and audits production dependencies at moderate+. This preserves future peer/bundled dependency semantics instead of copying a hand-selected subset of manifest fields. A new advisory fails; a temporary exception also fails once its advisory disappears, forcing removal instead of becoming permanent.

After the 2026-10-03 maintenance update, the production source graph and the consumer graph have no exceptions; only the development graph carries the zod exception above. Registry consumers can resolve
Transformers 4.3.0, which depends on patched Sharp and an ONNX Runtime generation that admits patched
adm-zip. The previous Sharp and adm-zip exceptions are removed; any moderate-or-higher production
advisory must fail the clean-consumer gate. Hosted CI must prove the actual newly resolved graph.
This policy does not repair historical installations or alter the already-published rc.3.

The source/MCPB override for Node-server is not inherited by an installed npm dependency, so the
consumer residual is closed through the declared range instead: `@modelcontextprotocol/node@2.1.2`
declares `@hono/node-server ^1.19.9 || ^2.1.3`, and a registry consumer therefore resolves the patched
2.x rather than the 1.x copy that `@modelcontextprotocol/node@2.1.0` pinned with `^1.19.9` for
[`GHSA-rmxm-3fg6-px4f`](https://github.com/honojs/node-server/security/advisories/GHSA-rmxm-3fg6-px4f).
Enquire does not invoke its `serveStatic` helper, and the hosted clean-consumer audit must keep proving
the newly resolved graph. A green npm audit only certifies advisories visible to its current index and
severity policy; it is not proof that this independently identified residual vanished.

A consumer may report multiple vulnerable package nodes because npm propagates advisories through
parent packages. Every release still requires a clean published-consumer audit plus the separate
compatibility, independent-audit and maintainer-authorization gates. npm publication itself is retired
(npm publication retired — frozen history, no further versions): the release assets are the GitHub
Release artifacts, and the consumer audit still governs what they contain.

## MCPB Basic boundary (`v4.0.0`; introduced in `v4.0.0-rc.2`)

The Basic bundle is an intentionally narrower distribution profile, not the full distribution archive. Its manifest grants one user-selected vault directory and launches a fixed surface of exactly 13 read-only tools with zero prompts. It disables write tools, watcher controls, persistent/on-disk indexes, embedding-model discovery, PDF, and OCR. Recommended search falls back to live in-memory TF-IDF, and the fixed launch contract also refuses to consult a full edition's existing embedding database or watcher-startup guard.

The archive contains the server JavaScript and ordinary JavaScript dependencies; a compatible MCPB host must supply Node.js 22.13 or newer. Which dependency versions an archive carries is verified per asset rather than asserted here: the remote consumer contract (`scripts/mcpb-consumer.mjs`) checks the versions actually present in the archive built from the tree it runs on, along with its content inventory, CycloneDX SBOM, and license/notice inventory, and a published asset's own SBOM records what that asset contains. On `main` the lockfile resolves `hono@4.13.28` (`package-lock.json`), and that graph ships with the next tag. Those controls do not claim a real desktop GUI acceptance run, signing, or directory approval.

enquire initiates no outbound calls while serving, but requested note content is returned to the MCP client. The host's directory approval and the client's own cloud/privacy behavior remain separate trust boundaries. Review the manifest and the published checksum/provenance record before granting a vault.

<a id="ocr-network-posture"></a>

## OCR (`obsidian_ocr_pdf`): network posture (offline-ENFORCED since v3.9.0-rc.10)

The `obsidian_ocr_pdf` tool (v2.10+) uses `tesseract.js` for image-PDF OCR. Tesseract.js's *default* behavior is to fetch the `<lang>.traineddata` file (~10 MB per language) from a CDN on first use of each language. **enquire `serve` blocks that path entirely** — so the "zero outbound network calls in serve mode" guarantee holds even for OCR.

**How it is enforced (the code guards, verifiable):**
- **Pre-flight throw.** Before any Tesseract worker is created, `extractPdfWithOcr` calls `assertOcrLangsInstalled(langs, langPath)` (`src/ocr.ts`), which `existsSync`-checks every requested `<lang>.traineddata` in the local tessdata cache and **throws, fail-closed**, if any is missing — naming the exact `install-ocr-lang` command. The check runs *before* the optional deps even load, so the guarantee holds on hosts without `tesseract.js`/`canvas`.
- **Read-only local cache.** The worker is created with `langPath` + `cachePath` pointed at the local tessdata dir and `cacheMethod: "readOnly"` — it never writes or re-fetches.
- **OIA Check 4e** (`scripts/oia-walk.mjs`) fails CI if any doc claims this offline guarantee while a code guard is absent (regression-proofs the claim).

**Installing a language pack (the ONLY OCR-related network call — explicit + opt-in, never during `serve`):**
```
enquire-mcp install-ocr-lang eng      # downloads eng.traineddata into the local tessdata cache
enquire-mcp install-ocr-lang chi_sim  # one code per invocation
```
Packs are cached under `$ENQUIRE_TESSDATA_DIR` → `$XDG_CACHE_HOME/enquire-mcp/tessdata` → `~/.cache/enquire-mcp/tessdata` (see `resolveTessdataDir`). For air-gapped hosts, run `install-ocr-lang` on an online machine and copy that directory across.

**Other mitigations:**
- The OCR tool is only registered when the optional deps (`tesseract.js`, `@napi-rs/canvas`) are installed — `npm install --omit=optional` leaves OCR unavailable, the strictest posture.
- Each rendered page's absolute pixel dimensions are clamped (`MAX_OCR_CANVAS_DIM`) so an adversarially huge PDF MediaBox can't OOM the process; per-call page count is capped (`DEFAULT_OCR_MAX_PAGES`, default 200; `--ocr-max-pages` configures watcher runs).
- All OCR entry points share one process-wide FIFO slot, a bounded waiting queue, and a finite default wall-clock budget. Client cancellation and timeout trigger render/worker/PDF cleanup; the slot remains leased until that cleanup settles.

Tracked in CHANGELOG under v3.7.16 P1-1 (original disclosure) → v3.9.0-rc.10 (offline enforcement shipped: pre-flight guard + `install-ocr-lang` + read-only cache + OIA Check 4e) → v3.12.0-rc.8 (timeout, admission and cancellation cleanup).

### OCR resource limits (v3.7.16 P1-2; completed v3.12.0-rc.8)

OCR is the slowest path in the project — ~1-2s per page on M1 CPU at default scale. Before the resource-control sequence, a single bearer-authenticated HTTP request could trigger unbounded OCR work and concurrent callers could multiply its canvas/WASM memory pressure.

The current controls are cumulative:

- **Page work:** `DEFAULT_OCR_MAX_PAGES=200` applies to both whole-document and explicit `pages: [from, to]` requests. A trusted host integration may set a different `maxPages`; the MCP tool does not expose that override. The guard runs before Tesseract starts.
- **Pixel work:** `MAX_OCR_CANVAS_DIM=5000` bounds the largest rendered side even for a hostile PDF MediaBox.
- **Concurrent work:** `MAX_CONCURRENT_OCR_CALLS=1` serializes MCP-tool and watcher OCR in one fair FIFO process-wide lane. `MAX_QUEUED_OCR_CALLS=4` bounds waiting requests because each retains its PDF buffer; overflow fails fast with a retryable busy error. At the maximum canvas dimension, one RGBA canvas alone is roughly 100 MiB before PNG/Tesseract buffers, so one slot is the safe cross-platform default.
- **Elapsed work:** `DEFAULT_OCR_TIMEOUT_MS=600000` bounds the complete call, including queue wait. Narrow the page range when the budget is exceeded.
- **Cancellation/cleanup:** the MCP SDK signal is propagated into OCR. Timeout or client cancellation cancels the active pdfjs render, terminates Tesseract, destroys the loading task, and surfaces a stable client-safe error. The caller is released immediately, but the concurrency lease is held until the underlying operation settles its cleanup, preventing a timed-out native/WASM task from overlapping a newly admitted one.

These controls live in the shared OCR core rather than only in `serve-http`, so stdio, HTTP, and watcher ingress have the same resource bound without imposing a blanket timeout on unrelated MCP operations.

## Persistent FTS5 index: privacy posture

When `--persistent-index` is enabled, the search-index file at `<vault-hash>.fts5.db` (alongside the parse cache) stores **chunked note content** (paragraph-level, ~4 KB each), the **comma-serialized tag list** of each note, and the **list of wikilink targets** as part of the FTS5 enrichment for recall.

- DB file + WAL (`<file>-wal`) + SHM (`<file>-shm`) sidecars receive a best-effort **`0600`** chmod after every successful admitted `open()` where POSIX modes work; chmod failure does not abort the completed open.
- A missing parent is requested with recursive mode **`0700`** mkdir, subject to a more-restrictive umask; an existing or explicitly selected parent is never path-chmod'd and remains operator-managed.
- `obsidian://chunk/{n}/{path}` resource returns the **raw original chunk text only** — the synthetic `[wikilink_targets: …]` enrichment used for FTS5 recall does NOT leak into the resource response.
- **Enrichment is bounded per source.** The synthetic `[section: …]` breadcrumb prefix is capped at 256 characters per chunk and at 262,144 characters in total per source; a prefix that does not fit in what remains of the per-source budget is omitted, and the chunk text itself is never shortened by that bound. A source whose paragraph-first split would exceed 8,192 chunks is packed across its logical lines instead, so the row count stays proportional to the source size and no logical line's text is dropped. `raw_content` is unaffected by either bound.
- Receipt-aware FTS rows are joined to matching source-state plus monotonic-revision receipts and omit durable quarantine markers. MCP search/chunk routes compare the receipt to the live regular file and synchronously revalidate it after their final filesystem await; exported receipt APIs leave that live-vault comparison to their caller, while the legacy methods preserve their receipt-free result shapes.
- Ownership is admission, not a rebuild signal: a populated database must identify the exact `vault_root` and FTS store class before Enquire issues persistent PRAGMA, schema, metadata, or content changes. Production discovery returns only `missing`, exactly schema-`empty`, exact-root `owned`, or generic `refused`; defaults are safe only for the first two, and a writer independently repeats admission. A foreign, missing-owner, malformed, or wrong-class store is refused; only an exact-root store may intentionally rebuild for an older supported schema or explicit tokenizer change. The stored `vault_root` must be an absolute path: an index whose stored root is relative was written by a build whose identity depended on the working directory, so it is refused and `clear-index` rebuilds it. The current index schema is v8; an index stamped below it is rebuilt by a synchronizing open and is not opened by the privacy-shared read path. Before every disk-backed FTS native open, the main/WAL/SHM/rollback-journal family is checked before dependency loading and again immediately before the constructor: every present leaf must be a singly linked regular file, and a missing main is accepted only with no sidecars. Node-`lstat`-recognized symlinks/junctions, special leaves, hardlinks, and orphan sidecars refuse. This assumes a stable parent and does not prove against a post-check entry swap or arbitrary Windows reparse tag. Runtime and stored tokenizer values must be exactly `unicode61` or `trigram`; unknown values are never coerced to the default. Refusal preserves the logical SQLite schema and committed cells, but does not promise container-byte, lock, recovery, or WAL/SHM identity across an admitted SQLite/VFS open.
- Manual purge: `enquire-mcp clear-index --vault <path>` preflights and removes the `.fts5.db`, `.fts5.db-wal`, `.fts5.db-shm`, and `.fts5.db-journal` files; unsafe shapes or non-ENOENT failures are loud.
- **Caveat:** SQLite WAL mode keeps the most-recent uncommitted writes in `<file>-wal`. If you delete only `<file>` manually (not via `clear-index`), some recently-indexed chunks may persist in the sidecar. Always use `clear-index` for full removal.

## Closed-loop feedback store (v3.11.0): data-at-rest posture

When `--feedback-weight > 0`, the `obsidian_mark_useful` tool records which recalled notes helped a query into a routing-key-scoped JSON sidecar at `<vault-hash>.feedback.json` (same cache dir as the parse cache / FTS5 index). For non-colliding roots this behaves per-vault; the legacy first-12-hex SHA-1 stem is not collision-proof root identity.

- **Lower-sensitivity than content indexes, not path-anonymous.** The file holds the canonical **absolute vault root** (for foreign-vault rejection), **relative note-path keys**, integer **useful / not-useful counts**, and an ISO timestamp per entry. It does **NOT** store note content, snippets, or query text, so unlike `.fts5.db` / `.embed.db` it cannot leak note *bodies*. A local reader can still learn the vault's absolute location, which notes were marked, when they were last marked, and the resulting usage-pattern counts.
- **Publication posture.** Each sidecar generation uses an exclusive unpredictable mode-`0600` sibling, file fsync, then rename; the published leaf is never chmod'd. A missing parent is requested with recursive mode-`0700` mkdir subject to a more-restrictive umask; an existing/custom parent is never path-chmod'd. This is atomic leaf replacement under the stable-entry/content boundary above, not a parent-fsync/power-loss guarantee.
- **Bounded.** At most `MAX_FEEDBACK_ENTRIES` (100,000) distinct notes are tracked; at the cap, existing entries still update but new paths are ignored. A serialized generation over `MAX_FEEDBACK_FILE_BYTES` (64 MiB) is refused before temp reservation/publication, and reopen enforces the same limit on the held descriptor before parsing. This bounds both path-cardinality growth and persisted read/write size from a misbehaving `serve-http` client.
- **Right-to-erasure.** `enquire-mcp prune` selects `<hash>.feedback.json`, legacy `.tmp`, recognized generated temp/stage leftovers, and family-valid SQLite WAL/SHM/rollback journals under routing stems other than the one kept, alongside the other reserved cross-stem erasable families — pinned by the erasure-completeness invariant (`tests/erasure-invariant.test.ts`). For non-colliding roots this removes a decommissioned vault's recognized family; a shared SHA1-12 stem cannot distinguish roots and remains the AH-9e migration residual. It preflights every selected artifact before deletion and fails loud on unsafe shapes or non-ENOENT inspection/deletion errors. Watcher startup interlocks are deliberately excluded from cross-vault GC because removing another vault's interlock could weaken a live/crash recovery boundary; only exact-vault `clear-embeddings` recovery may remove one. Feedback is **preserved across `clear-cache`** (it is user-generated signal, not regenerable cache); preview and then run `prune --yes` to remove it. Exact reserved-name impersonation and active entry/content tampering remain outside the guarantee above.
- **Erasing the ACTIVE vault's marks.** `prune` above reaches only OTHER routing stems, and `clear-cache` deliberately excludes this subclass because the marks are user-recorded state rather than derived data. `enquire-mcp clear-feedback --vault <path>` is the command that removes the current vault's sidecar and any generated sibling, under the exclusive family lease and the shared erasure-receipt rule (only `ENOENT` is idempotent success; a removal is believed only once the entry is re-statted absent). A `serve` running with `--feedback-weight > 0` republishes the sidecar on its next recorded mark, so stop it first when the intent is permanent erasure.
- **Opt-in.** With `--feedback-weight` unset or 0 (the default), the tool is not registered, no boost is applied, and no feedback file is ever created.

## HTTP transport (v2.6.0): bearer auth + remote-MCP posture

The `serve-http` subcommand (added v2.6.0) exposes the same MCP server over [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) so remote MCP clients (for example claude.ai web, ChatGPT, Cursor HTTP mode and mobile MCP clients) can reach a remote vault; compatibility is verified at CI level only, not by a real-client run. Since v4 it serves strict modern `2026-07-28` requests and supported legacy 2025-era clients from the same registration factory. It introduces a network-exposed endpoint that the default stdio path doesn't have. The threat model + deployment recipes are documented at length in [`docs/http-transport.md`](docs/http-transport.md); this section is the canonical security posture.

### What we protect against

- **Unauthenticated read.** Wrong/missing token → 401, fail-closed at the auth middleware before any tool dispatch. The startup itself refuses to bind without `--bearer-token` (or `--bearer-token-env`) of length ≥16 chars.
- **Token timing leaks.** Bearer compare hashes both presented and expected token with SHA-256 first, then `crypto.timingSafeEqual` on the equal-length 32-byte digests. No length oracle; equal-length compare is constant-time.
- **Token logging.** Stderr / log output uses the SHA-256 prefix as the rate-limit key — the raw bearer token never appears in logs, error messages, or rate-limit state.
- **Rate-limit abuse.** Per-token sliding 60-second window, default 120 requests/minute. Tunable via `--rate-limit` (`0` disables for trusted private LANs). 429 + `Retry-After: 60` on overflow.
- **DNS-rebinding / Origin admission.** A request without `Origin` is accepted for native MCP clients. Every **present invalid Origin**—unlisted, opaque `null`, malformed, duplicated/comma-joined, or otherwise not an exact configured HTTP(S) origin—gets `403` before OPTIONS, health, routing, auth, rate-limit, body parsing, session allocation, or MCP dispatch. `--cors-origin '*'` is rejected at startup because wildcard admission cannot enforce the [MCP Streamable HTTP Origin requirement](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#security--endpoint).
- **CORS-based credential leakage.** After Origin admission, the exact matched server-controlled allowlist value is used for `Access-Control-Allow-Origin`, with `Vary: Origin` and `Access-Control-Allow-Credentials: true`. Hostile input is never reflected. A browser client—including a same-origin page—must be listed explicitly; default empty admits only clients that omit the `Origin` header.
- **Body bombs.** Per-request body size cap derived from `--max-file-bytes` as `max(4 MiB, max-file-bytes × 6 + 64 KiB)` (~30.06 MiB at the default 5 MiB file cap: JSON `\u00xx` expansion plus envelope headroom), enforced as we accumulate chunks. Overflow returns `413 Request body too large` before JSON.parse; malformed bodies still get `400 Parse error`.
- **Content-Type and protocol downgrade.** Every POST requires an unambiguous `application/json` media type before parsing. The official SDK v2 classifier routes claim-less legacy traffic; every malformed, mismatched, or unsupported modern claim remains on the strict modern error path and is never retried against the legacy session registry. A modern request carrying `Mcp-Session-Id` cannot attach to a legacy session.
- **Privacy filter (`--exclude-glob` / `--read-paths`)** applies identically to HTTP and stdio paths. The same audit-tested filter runs at every search/read/walker boundary; there are no HTTP-specific shortcuts. v2.0.0-beta.2 P0 fixes for FTS5 + embed-index search apply here.
- **Tag-deletion / write-tool gating.** All write tools (chat-thread-append, frontmatter-set, create/append/rename/replace/archive) remain gated by `--enable-write` regardless of transport. HTTP doesn't lower the bar.

### What we do NOT protect against (deliberate non-goals)

- **TLS termination.** We bind plain HTTP and assume a tunnel (Tailscale Funnel / Cloudflare Tunnel / nginx + Let's Encrypt) handles HTTPS. We deliberately default `--host 127.0.0.1` so direct internet exposure is opt-in via `0.0.0.0`. Recipes in `docs/http-transport.md` walk through the tunneled deployments.
- **Compromised client.** A user who pastes their bearer token into a malicious chat or who lets it leak via `ps aux` / shell history is owned. Hence `--bearer-token-env <name>` (read from env) and `enquire-mcp gen-token` (32-byte base64url generator). Treat the token like a password.
- **DoS from a single token.** A malicious client can fire rate-limit-budget worth of requests indefinitely; we just answer 429 once over budget. Use the tunnel's WAF for upstream DoS protection. Single-process — for shared limits use a reverse proxy with its own rate-limit module.
- **Multi-tenant cross-token attacks.** This is a single-tenant tool. A small team should run **one process per user** (e.g. systemd template unit) and not share tokens. We don't do tenant isolation in-process beyond the per-token rate-limit.
- **OAuth.** No OAuth flow, no token minting, no refresh logic. Static long-lived bearer is by design — generated with `enquire-mcp gen-token`, rotated manually. OAuth is tracked for v2.7+ if a user explicitly needs it.

### Stateful sessions — legacy lifecycle (v2.14.0+; preserved in v4)

v2.6.0 initially shipped **stateless** mode only (fresh `McpServer` per request over the SHARED vault + FTS5 + embedding handles). v2.14.0 added an **opt-in stateful** mode via `--stateful` for legacy clients that need persistent state across requests (the ChatGPT custom GPT action recipe in `examples/chatgpt-actions.md` is a configuration example, not a verified client). In v4, modern `2026-07-28` requests remain per-request and never enter this registry; `--stateful` preserves the established legacy initialize/session/SSE/DELETE path. Stateful posture:

- **Off by default.** `--stateful` is explicit opt-in; stateless remains the default for minimum attack surface. Short-running tools (search, read, frontmatter ops) work fine stateless and don't need the persistence-aware shutdown complexity.
- **Session ID generation.** `Mcp-Session-Id` is `randomBytes(16).toString("hex")` — 128 bits, allocated at `initialize` time, returned in response header. Clients must echo it on subsequent requests; an unknown or closing ID on a POST or GET returns 404 (no info leak about whether the ID was ever valid), while `DELETE` of an unknown or already-terminated ID is the idempotent **204** described below.
- **Per-token rate limit; no separate per-session quota.** The bearer-token rate limit applies to every authenticated stateful request, and there is no additional per-session limiter — one token holding multiple sessions spends that token's budget. Sessions are anchored to a bearer token; each session is bound to the token that initialized it.
- **Max concurrent sessions cap.** `--max-sessions <n>` (default **100**). New sessions beyond the cap return **503 + `Retry-After`**. Prevents memory exhaustion via session-spam.
- **Idle eviction is lazy, not timer-driven.** `--session-idle-timeout-ms <n>` defaults to **1,800,000 ms = 30 min**. Before every authenticated stateful request, the registry lazily sweeps sessions whose last activity is older than the cutoff. A session currently inside `transport.handleRequest()` is treated as active and skipped; a later request can evict it after that handler finishes. With no later traffic, an idle session can remain allocated until shutdown, while `--max-sessions` still bounds the registry and a new initialize request runs the sweep before the cap check.
- **Explicit termination preserves persistent writes past the ordinary drain.** `DELETE /mcp` marks the session closing (so concurrent GET/POST requests reject) and waits up to `DELETE_DRAIN_MS` (**5 seconds**) for pre-existing POST / initialize calls (`inFlightCalls`) to finish. A concurrent DELETE receives retryable **409**, not a false idempotent success. Long-lived GET SSE streams are excluded because teardown closes them. Persistent write requests are identified from `TOOL_MANIFEST` and counted in `inFlightWrites` through SDK response delivery. If the bound expires, rollback-safe batch tools (`rename`, `replace`, `archive`) receive an abort signal and restore every effect committed by that invocation; atomic/single-effect tools finish instead of being cut off. All persistent MCP mutations sharing the same vault or feedback store are serialized, so one request's rollback cannot overwrite a later MCP write. The transport remains alive and DELETE returns retryable **409** + `Retry-After`; the client retries DELETE after the original tool call settles. An unknown or already-terminated `Mcp-Session-Id` remains idempotent **204**.
- **GET /mcp for persistent SSE.** A `GET /mcp` with a valid `Mcp-Session-Id` opens a server-sent-events stream for server-initiated notifications. Same auth + rate-limit predicates as POST. The stream closes on DELETE or process shutdown; while open it counts as active for the lazy sweep and is not evicted as idle.
- **Privacy filter parity.** `--exclude-glob` / `--read-paths` apply identically to stateful and stateless paths. There is no codepath where a stateful session bypasses the privacy filter.
- **Graceful shutdown.** SIGINT / SIGTERM / `beforeExit` close the initialize gate, remove the current session snapshot, and drain pending initializes + `inFlightCalls` under the same ordinary bound. Before transport teardown, rollback-safe batch writes are cancelled and restored while atomic/single-effect writes are allowed to finish; this integrity tail may exceed five seconds. Long-lived SSE streams and stuck reads are terminated rather than awaited.
- **Per-request shutdown parity.** The strict v4 handler and legacy-stateless path share an aggregate write tracker across their fresh per-request server instances. Shutdown closes their admission synchronously, grants a bounded ordinary-request grace, rolls back cancellation-safe writes, waits for finish-only effects, and closes the official handler before shared vault/index dependencies.

Out of scope (stateful mode specifically):
- **Session takeover** if a bearer token leaks. The session-id is in a response header, not a secret — possession of the bearer token is sufficient to initialize new sessions OR (if the attacker captured a previous `Mcp-Session-Id`) re-attach to an existing one. Treat the bearer token as the trust boundary; don't share it.
- **Cross-session leakage.** Each session has its own `McpServer` instance but shares the vault + FTS5 + embedding handles. A misbehaving tool that mutates shared state could affect other sessions. Write tools (`--enable-write`) are still atomic per-file; read tools don't mutate. We don't run per-session sandboxing — single-tenant tool, see "Multi-tenant cross-token attacks" above.

### Observability

- Ready banner on stderr: `enquire <version> ready (read-only|WRITE-ENABLED, vault=…) (transport=http, bound=…)`.
- Transport errors written to stderr with no token / no credential leakage.
- `/health` endpoint (`GET /health → 200 ok`) is **unauthenticated** and exists specifically for tunnel/uptime monitors. It returns the literal string `ok` — no version info, no vault path, no operational metadata. Health probes can't be used to fingerprint the deployment.
- `OPTIONS` preflight requests are unauthenticated (per CORS spec) but still cross the outer Origin-admission guard: an exact allowlist match can receive CORS headers, while any other present Origin gets `403`.

## Obsidian Bases (`.base`) execution (v3.2.0+): parser + DSL posture

`obsidian_list_bases` / `obsidian_read_base` / `obsidian_query_base` parse user-authored YAML files and evaluate a filter-DSL subset against the vault's markdown notes. New attack surfaces vs the markdown-only v1.x baseline:

**Threat model:**
- **Malformed YAML / YAML bombs.** Parsed via `js-yaml@5`'s default `load` (YAML 1.2 core schema — the safe-by-default successor to v3's `safeLoad`; the same engine used for frontmatter since v3.10.0-rc.53, migrated v4 → v5 in v3.11.0-rc.6). No `!!js/function` / `!!js/regexp` tag, no code-execution path. Malformed YAML throws and is caught before our zod schema validation runs. The quadratic merge-key DoS (GHSA-h67p-54hq-rp68) that affected the previously-bundled js-yaml@3 is gone at the ROOT in js-yaml@5, which does NOT resolve YAML merge keys (`<<`) at all (YAML 1.2 core has no merge key) — not merely patched. **Honest scope (not over-claimed):** js-yaml still resolves YAML anchors/aliases (`&a`/`*a`), so a deeply-nested-alias "billion-laughs" document is **not** specifically rejected at parse time — there is no code guard for general alias-expansion bombs. This is acceptable under the threat model: `.base`/frontmatter YAML is authored in the user's **own single-user local vault**, not supplied by a network attacker; it is not parsed from untrusted remote input.
- **ReDoS in DSL predicate regexes.** Each predicate is matched against a small set of fixed, non-backtracking regexes (`^tag\s*(==|!=)\s*..." literal "$"` style). No user-controlled regex compilation. Predicate strings that don't match any pattern fall into `unevaluated_predicates` and are treated as `false` (**fail-closed since v3.6.2 HN-2** — exclude the row rather than over-include it). The unevaluated set is surfaced to the caller via `BaseQueryResult.unevaluated_predicates` so a typo is visible in the response itself, not just in stderr. Pre-3.6.2 the policy was the opposite (permissive `true`); the v3.6.2 audit batch flipped it after an external auditor flagged the over-include risk for `inDate`/formula-style predicates. They don't cause regex evaluation against user content either way.
- **Path traversal via `.base` file path.** `obsidian_read_base({ path })` and `obsidian_query_base({ path })` resolve through `vault.readBinaryFile` → `vault.resolveSafePath` — the same realpath + `--exclude-glob` + `--read-paths` chain as `readNote`. Symlinks-out-of-vault rejected; excluded paths refuse to load.
- **Filter against private paths.** `queryBase`'s vault walk goes through `vault.listFilesByExtension(".md", folder)`, which respects `--exclude-glob` / `--read-paths`. A `.base` filter cannot surface content that the privacy filter would block from `readNote`.
- **Outbound wikilink-set materialization.** v3.5.0 added `linksTo()` predicate evaluation; the per-note outbound set is computed from `extractWikilinks(body)` — same parser as the read-only `obsidian_get_outbound_links` tool. No new file reads or path resolution beyond what's already exposed.

**Out of scope (deferred):**
- **Formula evaluation** (`formulas:` section). Our DSL is filters-only; formulas are surfaced as metadata via `obsidian_read_base` but never evaluated. Until a formula evaluator ships (separate sprint), there is no code execution path through `.base` formulas — they're inert strings.
- **Summaries / aggregations.** Same — surfaced as metadata, not evaluated. No SQL-injection-class concern since there's no executable backend.
- **Date arithmetic** (`inDate` etc). Falls into `unevaluated_predicates` and is **fail-closed** (excludes the row) since v3.6.2 HN-2. No date-parser surface yet; when one ships, this section gets a dedicated subsection covering its threat model.

When formula evaluation lands, this section gets an "Expression engine sandbox" subsection covering the threat model for that.

## GraphRAG-light: wikilink community detection (v3.4.0+): graph-build posture

`obsidian_get_communities` builds an in-memory undirected graph from every resolved `[[wikilink]]` in the vault, then runs single-phase Louvain modularity optimization. New attack surfaces:

**Threat model:**
- **Vault-wide read amplification.** Where a single `obsidian_read_note` call reads one file, `obsidian_get_communities` reads ALL markdown files in the vault (or under `--folder` if specified) to extract their wikilinks. Privacy filter is honored: excluded/disallowed paths are never in `listFilesByExtension(".md")`'s output, so they don't contribute nodes or edges to the graph. The graph is also bounded by the vault: nodes are vault-relative paths only, no off-vault leakage.
- **Memory bounds on huge vaults.** The adjacency map is `Map<path, Map<path, weight>>` — O(|V| + |E|). For a vault with 50K notes and average degree 10, that's ~250 KB of node strings plus ~3 MB of edge weights — comfortably bounded. Pathologically dense vaults (every note links every other note) hit O(|V|²) memory; this is acceptable since the dense case is implausible and the user controls the vault.
- **Modularity-optimization compute bounds.** Louvain is capped at 50 passes per `detectCommunities` call; each pass is O(|E|). On a 50K-node vault with 500K edges this is ~25M ops × 50 = ~1.3B ops, ~5-10 s wall time. The tool is read-only and per-call (we don't cache), so cost is paid only when the agent explicitly invokes the tool. No persistent background work.
- **No LLM call surface.** The server stays LLM-free for this tool — the agent is expected to summarize communities itself with the member list we return. There is no code path where `obsidian_get_communities` makes outbound HTTP or invokes an embedding model.

**Out of scope:**
- **Multi-phase Louvain refinement.** Single-phase is "good enough up to ~50K notes" by design; the trade-off is documented in `src/communities.ts`. Vault > 50K notes may see lower modularity quality, but never an unbounded compute spike (the 50-pass cap holds).
- **Adversarial graph construction.** A vault author could construct a graph designed to be slow to partition (e.g. specific dense bipartite structures). Acceptable — the user owns the vault; there is no "attacker writes a vault" threat model.

## Residual windows recorded for v4.0.0 (audit cycle 4, 2026-12-16)

The fourth audit cycle closed the cheap part of every ship-blocker the state-driven audit of the merged candidate `982249b` returned. What remains open by decision is named here, with what is checked and what is not.

- **Only the FTS index is bound to the served vault root.** `buildMcpServer` refuses a `ServerDeps` whose `ftsIndex` was not opened for the prepared vault's root (`FtsIndex.vaultRootPath()`, compared through `Vault.isOwnRoot` without I/O). The other persistent dependencies a programmatic caller can supply — the HNSW context, the watcher's embed database and the feedback store — are not compared with that root, so a caller that pairs this vault with one of them opened for another root is not refused at registration.
- **The release transaction's readiness re-evaluation is not atomic with publication.** `require_fresh_required_checks` is evaluated a second time immediately before the single publication `PATCH`, after the latest-release read, so a rerun of a required job that began during that read can no longer authorize the `PATCH`. What remains: the interval between that second evaluation and the `PATCH` itself, and the absence of any serialization that would make the evaluation and the `PATCH` atomic against a rerun; the post-publication verification reconciles assets, release state and channel identity without re-reconciling CI, and the producer handoff is pinned before the final refresh rather than bound to the attempt that produced the published bytes. The second evaluation is pinned by structural controls over the script text only; a runtime error in it fails closed before the `PATCH`, so the draft stays unpublished.
- **A check-then-write window and a publish-then-unlink window remain in the write paths.** `assertSnapshotStillCurrent` verifies a target immediately before the write, and the two-step rename publishes the destination before it removes the source: another process can still replace a file between that verification and the write, and a newer version of the source written after the rename started can still be removed.
- **An external save can still race an append (A2-01, related to DI-08).** After the last pre-write check, an editor or sync client can replace the name. The open writer can then append to an unlinked file. `Vault.appendNote` checks a receipt, not a lock against other processes: `confirmedAppendMtime` compares descriptor identities, verifies the expected size and exact new byte range, and reopens the name after readback. Missing identity, a mismatch or an unreadable result means `indeterminate`, not `appended_bytes`. Only the submitted addition (including its separator) goes to the hidden `.enquire-rollback/` namespace; recovery can itself fail. Inspect the note before retrying. Another save can still win during or after the final check; a strict guarantee would require coordination with external writers. This residual window is accepted.
- **The append guard keys on the physical path, not on the inode.** `Vault.appendNote` refuses a physical target whose basename is not Markdown after symlink resolution, so a `Link.md` symlink to `data.json` is refused. A hardlink alias keeps the Markdown basename while sharing one inode with a non-Markdown file, so an append through such an alias is not refused by this guard.
- **A bounded recovery name is not decodable.** The recovery basename of a snapshot whose percent-encoded name would overflow a path component is a bounded ASCII prefix plus `--<the first 16 hex characters of the SHA-256 of the full original basename>`; it stays bound to its source through that digest and is not promised to decode back to the original name. The recovery write itself can still fail (read-only vault, size cap, exclusion), which is reported as `NOT recoverable`.
- **The FTS enrichment bound is a budget, not zero.** A source can still receive up to 262,144 characters of `[section: …]` prefix in total and up to 8,192 paragraph-first chunks before the packed fallback applies; the bound removes the unbounded amplification, not every repetition.
