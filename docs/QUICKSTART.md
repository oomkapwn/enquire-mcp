> **Distribution status:** enquire-mcp ships **only through GitHub Releases**. npm publication and MCP Registry publication are retired; the npm package is frozen history (`@latest` = 3.11.6, `@rc` = 4.0.0-rc.3) and receives no further versions. Every release from the `v4.0.0` tag onward publishes 8 GitHub Release assets: the self-contained MCPB Basic bundle (`enquire-mcp-basic-<version>.mcpb`) with its checksum, content manifest, SBOM, third-party licenses and provenance record, and the full distribution archive (`enquire-mcp-full-<version>.tgz`) with its checksum. The [`v4.0.0` release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0) is created from that tag and carries those 8 assets; its downloads are available once that GitHub Release is published. This candidate was prepared on 2026-12-13, when the latest published release was [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), which predates this workflow and carries the 6 Basic assets only.

# Quickstart — enquire-mcp in 5 minutes

From one GitHub Release to a working **long-term memory layer for your AI agents**, backed by your Obsidian vault, inside an MCP client (Claude Desktop is the configuration example used below). One happy path. Concrete commands, expected output, troubleshooting at the bottom.

> **What "memory layer" means here.** Unlike vendor-specific chat memory (Claude Memory, ChatGPT Memory, Cursor memory) that locks your knowledge into one provider's cloud, enquire-mcp turns any directory of `.md` files into queryable, semantically-searchable memory that an MCP-compatible agent can query. The knowledge is yours, in plain markdown, portable forever.

## What you'll get

- **Hybrid search** across every `.md` in your vault — BM25 + TF-IDF fuse two exact-token lexical signals via Reciprocal Rank Fusion (Cormack et al, 2009). Build the optional embedding index when you need synonym, paraphrase, or cross-language recall.
- **Top-K ranked notes with snippets** — each result returns the matching note path, a ~120-char snippet around the hit, and per-signal scores so you see why it ranked.
- **No Obsidian app required** — any directory with `.md` files works. Obsidian doesn't even need to be installed.
- **Configured for MCP clients** — Claude Desktop, Claude Code, Cursor, ChatGPT custom GPT, Codex, OpenClaw and mobile MCP clients are configuration examples; compatibility is verified at CI level only (official reference SDK client, packed-consumer matrices, MCPB artifact), not by a real-client run. One server, one config snippet per client.

## Prerequisites

- **Node 22.13+ required** (the required `test (22)` and `smoke` jobs run on the literal `engines.node` floor, exactly 22.13.0, with strict engine checks; `test (24)` retains the newer-major control — unchanged since the historical `v3.12.0-rc.22` prerelease). On Node 20 the package manager reports `EBADENGINE` / an unsupported engine and the runtime is unsupported; if you must stay on Node 20, pin to v3.7.12 or earlier.
- **An Obsidian vault folder** — any directory containing `.md` files. If you don't have one, `mkdir ~/TestVault && echo "# Hello" > ~/TestVault/note.md` is enough to follow this guide.
- **An MCP client** — for example Claude Desktop, Claude Code, Cursor, ChatGPT custom GPT (with remote MCP), Codex or OpenClaw; another MCP-compatible client is configured the same way and was not verified.

## Step 1 — Download the release from GitHub

Every release from the next tag onward publishes 8 assets to its GitHub Release: the self-contained MCPB Basic bundle with its checksum, content manifest, SBOM, third-party licenses and provenance record, plus the full distribution archive with its checksum. Pick one path.

**Basic — MCPB bundle.** The [`v4.0.0` GitHub Release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0), created from the `v4.0.0` tag, carries `enquire-mcp-basic-4.0.0.mcpb` together with its checksum, inventory, SBOM, notices and provenance record; its downloads are available once that release is published. The release published before it, the [`v4.0.0-rc.9` release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), carries `enquire-mcp-basic-4.0.0-rc.9.mcpb` with its checksum, inventory, SBOM, notices and provenance record. Your MCPB-compatible host must supply Node.js 22.13 or newer; the bundle supplies the server JavaScript and ordinary JavaScript dependencies.

1. Download the Basic bundle of the release you picked (`enquire-mcp-basic-4.0.0.mcpb` from the `v4.0.0` release once it is published, `enquire-mcp-basic-4.0.0-rc.9.mcpb` from the release published before it) and its `.sha256` file.
2. Verify the downloaded bundle against that checksum.
3. Open the `.mcpb` in your compatible host, review its manifest, and choose the one vault directory it may access.
4. Start a new client conversation and ask it to list or search your notes. If you choose this path, skip the archive-based configuration in Steps 2–3.

The manifest exposes exactly these 13 read-only tools: `obsidian_list_notes`, `obsidian_read_note`, `obsidian_search`, `obsidian_search_text`, `obsidian_get_recent_edits`, `obsidian_stale_notes`, `obsidian_resolve_wikilink`, `obsidian_get_backlinks`, `obsidian_get_outbound_links`, `obsidian_list_tags`, `obsidian_stats`, `obsidian_frontmatter_get`, and `obsidian_frontmatter_search`. `obsidian_search` is the recommended agent-facing search and lazily uses in-memory TF-IDF in Basic; `obsidian_search_text` remains available for exact lexical diagnostics. The bundle exposes zero prompts and no write, watcher, persistent/on-disk index, model-install, PDF, or OCR controls. Its fixed launch contract also blocks discovery of any full-edition embedding database and watcher guard already present for the vault. The shared runtime still contains general CLI modules and ordinary JavaScript dependencies, but those extra controls are not admitted by the fixed manifest allowlist; native/optional hybrid dependencies are omitted.

For inspection, the release workflow requires build/release provenance, a deterministic logical-content inventory, a CycloneDX SBOM, and a third-party license/notice inventory before publication. The `.mcpb` byte stream itself is not reproducible because the pinned upstream packer records pack-time metadata. The bundle initiates no outbound calls while serving; note content requested by the connected MCP client leaves enquire's local process boundary and is then governed by that client's privacy terms. Real desktop GUI installation, signing, directory approval, and any public directory listing remain maintainer-gated acceptance work.

**Full — distribution archive.** `enquire-mcp-full-<version>.tgz` carries the same verified bytes as the canonical Linux package archive built in CI. It ships from the `v4.0.0` tag onward, from the `v4.0.0` release; the release published before it, the [`v4.0.0-rc.9` release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), carries the Basic bundle only. Install it as a dependency of a separate consumer project — the path the `package-consumer` CI gate verifies on Linux, Windows and macOS. Unpacking the archive alone creates neither the `enquire-mcp` bin command nor the installed dependencies; the `npm install` below is what creates them. Do not unpack the archive and run an install inside its `package/` directory: the package's root `prepare` hook deletes `dist` and rebuilds it with a dev-only compiler that a production install does not provide.

```bash
mkdir enquire-mcp-full && cd enquire-mcp-full
npm init -y
npm install /absolute/path/to/enquire-mcp-full-<version>.tgz
export PATH="$PWD/node_modules/.bin:$PATH"
enquire-mcp --version
```

Expected output: exactly the version of the archive you installed. npm publication is retired: the npm package is frozen history (`@latest` = 3.11.6, `@rc` = 4.0.0-rc.3) — npm publication retired — frozen history, no further versions — so `npm install` from the npm registry is not a route to a current or future version. The [CHANGELOG](../CHANGELOG.md) identifies the exact contents of each release.

For a client-specific install action, run `enquire-mcp configure --client <name> --vault /absolute/path`. The preview prints a native review URI only where the client officially accepts an arbitrary local definition (VS Code), a copy-and-run command where the client exposes one (Claude Code and Codex), and an explicit **copy-only** label where public one-click routes are limited to Marketplace/Registry entries. Every mode includes the exact generated config as the fallback.

## Step 2 — Smoke test (30 seconds)

Preview one package-coherent basic-tier activation before touching indexes or model caches (`first-run` is part of the stable surface from 4.0.0; it was a `v3.12.0-rc.2` prerelease preview before that):

```bash
enquire-mcp first-run --tier basic --client claude-desktop --vault /absolute/path/to/your/vault
```

Default `first-run` is non-destructive: it validates the vault through `configure`, prints the physically pinned client snippet, and lists the exact remaining command without running it. For basic, explicit `--apply` runs only the read-only doctor check; for hybrid tiers it is the consent boundary before indexes/model-cache state may be created:

```bash
enquire-mcp first-run --tier basic --client claude-desktop --vault /absolute/path/to/your/vault --apply
```

Expected output: the generated config followed by a `READY for basic` checklist with the vault path and watcher-startup interlock both `OK`. Optional hybrid/PDF/OCR capabilities may show `WARN`; they do not block the basic live-scan tier. The underlying `doctor --tier basic` reads vault/index/cache state but does not write SQLite contents/schema or create SQLite sidecars (ordinary reads may update OS access-time metadata). A stranded interlock is required-fail because every server start would refuse it; stop all enquire processes, clear it through strict recovery, and rebuild with the same model, quantization, late-chunk, privacy and PDF settings before retrying. A READY verdict covers structural/runtime prerequisites only: it does not certify index freshness, complete PDF coverage, watcher delivery, OCR language packs, or model artifact integrity/inference loadability.

For machine-readable diagnostics, run `enquire-mcp doctor --tier basic --vault /absolute/path/to/your/vault --json`; each check includes `required`, and active/large/unstable SQLite sources report `unverified` rather than “missing.” If you prefer zero setup, skip this step and continue with the config in Step 3.

## Step 3 — Wire into Claude Desktop (60 seconds)

Open Claude Desktop's config file:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

Add the `enquire` block under `mcpServers`. If the file is empty or missing, paste the whole snippet:

```json
{
  "mcpServers": {
    "enquire": {
      "command": "enquire-mcp",
      "args": ["serve", "--vault", "/absolute/path/to/your/vault"]
    }
  }
}
```

What each piece does:

| Field | Meaning |
|---|---|
| `"enquire"` | Display name for the MCP server inside Claude Desktop. Rename freely. |
| `"command": "enquire-mcp"` | The CLI installed in Step 1. Claude Desktop spawns this as a child process. |
| `"args": ["serve", ...]` | `serve` is the default subcommand — starts the MCP server over stdio. |
| `"--vault", "/abs/path"` | Required. Absolute path to the directory containing your `.md` files. |

Notes:

- The vault path **must be absolute** — `~/MyVault` won't work; use `/Users/you/MyVault` (or run `realpath ~/MyVault` to get the absolute form).
- If Claude Desktop can't find `enquire-mcp` on its `PATH`, point `"command"` at the absolute path of the executable you installed (for example `node_modules/.bin/enquire-mcp` inside the consumer project you installed the Full archive into — unpacking the archive alone creates no bin command) and keep the same `serve` and `--vault` arguments. npm and npx are retired acquisition channels: the npm package is frozen history (npm publication retired — frozen history, no further versions).

Save the file.

## Step 4 — First search (60 seconds)

**Fully quit Claude Desktop** (Cmd-Q on macOS — closing the window isn't enough) and reopen it.

In a new conversation, ask:

> Search my vault for everything about RAG

What happens under the hood (this is what enquire-mcp itself does; Claude Desktop is the configuration example here, not a verified client):

1. If the client invokes `obsidian_search` with your query, the server processes it as follows:
2. The server fuses every available ranker — BM25 (if `--persistent-index` is on), TF-IDF cosine (always on), and ML embeddings (if you've built them via `setup`) — using Reciprocal Rank Fusion with `k=60`.
3. A wikilink graph-boost counts in-degree among the fused top-K and uses it as a tie-break after RRF (it cannot override a stronger ranker signal).
4. Each returned hit carries `path`, `title`, `score`, `snippet`, and a `per_signal` block showing which ranker contributed at what rank — observability built into the response shape.

The server returns ranked hits with paths, snippets and per-signal scores; whether a client shows a tool-call indicator or adds its own synthesis is that client's behavior and was not verified here. The raw tool response shape looks roughly like:

```json
{
  "query": "RAG",
  "method": "rrf",
  "k": 60,
  "signals_used": ["tfidf"],
  "total_candidates": 12,
  "matches": [
    {
      "path": "02_Notes/RAG-architecture.md",
      "title": "RAG architecture",
      "score": 0.0328,
      "snippet": "…retrieval-augmented generation (RAG) fuses dense and sparse…",
      "per_signal": { "tfidf": { "rank": 1, "score": 0.41 } }
    }
  ]
}
```

If the tool call doesn't fire, see **Troubleshooting** below.

Want to test from the terminal instead? Once you've built the FTS5 index via `setup`, the `eval` subcommand will run a full retrieval benchmark against a JSONL of known-relevant queries (see [`examples/queries.jsonl`](../examples/queries.jsonl) for the format).

## What's next

You now have working TF-IDF search. To unlock the full hybrid stack:

- **Give your agent a repeatable operating loop** — use the
  [agent lifecycle recipes](../examples/README.md#agent-lifecycle-recipes) for
  first recall, evidence follow-up, stale-fact revalidation, weekly synthesis,
  research capture, and exact-confirmation safe writes.
- **Prepare hybrid** — first preview `enquire-mcp first-run --tier hybrid --client claude-desktop --vault /absolute/path/to/your/vault`; inspect its generated config and planned effects, then repeat with `--apply`. It runs the same physical package's idempotent `setup`, verified `rerank-bge` acquisition, and tier-aware `doctor`, stopping at the first failure with an exact resume command. The manual equivalent remains `setup` → `install-model rerank-bge` → `doctor --tier hybrid` → `configure`; use it when you need to drive individual steps. `first-run` joined the stable surface in 4.0.0; the historical `v3.12.0-rc.2` prerelease first carried it.

The physical pin deliberately prioritizes exact package/cache coherence over automatic upgrades. Re-run `configure` after moving or upgrading Node/enquire-mcp, changing installation method, or clearing a package cache; a config whose pinned executable was removed cannot update itself.
- **PDF search** — add `--include-pdfs` to setup, verify with `doctor --tier hybrid-live`, and generate the client config with `configure --tier hybrid-live`. PDFs get blended into `obsidian_search` results with `[page: N]` citation markers.
- **Cross-encoder reranking** — pre-cache `rerank-bge`, then add `--enable-reranker`. Measured +15.5 NDCG@10 / +24.7 MRR (60-query ablation).
- **Approximate nearest-neighbor retrieval** — add `--use-hnsw`. The HNSW index persists to disk to avoid an unchanged-corpus rebuild; benchmark latency and recall on your own vault.
- **Harder questions** — try `obsidian_hyde_search` (HyDE retrieval, Gao et al 2023) when the literal query phrasing doesn't match how the notes are written.
- **Full 47-tool surface** — see [`docs/api.md`](./api.md) for every read/write tool, MCP resource, and prompt.

The hybrid JSON in [`examples/claude-desktop-hybrid.json`](../examples/claude-desktop-hybrid.json) is an illustrative absolute-executable template. Prefer the physically pinned output from `configure`.

## Troubleshooting

**Claude doesn't show the tools.** Fully quit and reopen Claude Desktop to reload the configuration, then check the tools the client lists: `obsidian_search` and the rest of the enabled surface should appear. How a given client loads or caches its configuration was not verified here.

**Search returns 0 results.** Confirm three things: (1) `--vault` is an **absolute** path (run `realpath` if unsure); (2) the directory actually contains `.md` files (`find /path/to/vault -name "*.md" | head` should print at least one); (3) for the preview path, the `doctor --tier basic` command printed by the same `configure` invocation exits 0. If you have privacy globs configured elsewhere, also check that `--exclude-glob` / `--read-paths` aren't accidentally hiding everything.

**`enquire-mcp: command not found`.** The directory that holds the `enquire-mcp` executable is not on your `PATH`. Add it — for the consumer project that holds the Full archive that is its `node_modules/.bin` directory — or point the client config at the absolute executable path (see Step 3).

**`ENOENT` or `unsupported engine` on install.** You're on Node < 22.13. Run `node --version` to confirm, then upgrade (e.g. via `nvm install 22 && nvm use 22`). enquire-mcp's required `test (22)` and `smoke` jobs run at exactly 22.13.0, matching `engines.node >=22.13.0`; `test (24)` is the newer-major control. For non-PDF Node 20 users, pin to v3.7.12.

**`Error: vault path does not exist`.** Either the path is wrong, or you used `~` instead of the absolute form. MCP clients don't expand `~` — use `/Users/you/MyVault` on macOS/Linux or `C:\Users\you\MyVault` on Windows. Paths containing spaces are fine as long as the JSON string itself is well-formed; no shell escaping needed inside `claude_desktop_config.json`.

**Embedding or reranker reports a cache miss.** Runtime commands (`serve`, `serve-http`, `query`, and `eval`) never download ML models implicitly; a missing cache fails closed and `obsidian_search` preserves its non-ML/RRF fallback order. Regenerate the config with the same installed executable that runs `setup`, `install-model`, and `doctor`; `configure` pins its real Node + entry paths. Two unpacked copies of the same version can still resolve different package-local caches.

After vault content changes, rerun `setup` or use `--watch`; a doctor READY result verifies structure/runtime prerequisites, not index freshness or corpus completeness.

## Help and links

- **Want proof before adoption?** Run the built-in eval harness on your own vault, inspect the published [`benchmarks`](./benchmarks.md), and verify the enforced local-first guarantees in [`SECURITY.md`](../SECURITY.md).
- **Issues / bug reports:** [github.com/oomkapwn/enquire-mcp/issues](https://github.com/oomkapwn/enquire-mcp/issues)
- **Security disclosures:** `oomkapwn@gmail.com`
- **Full tool reference:** [`docs/api.md`](./api.md)
- **Remote MCP over HTTP:** [`docs/http-transport.md`](./http-transport.md)
