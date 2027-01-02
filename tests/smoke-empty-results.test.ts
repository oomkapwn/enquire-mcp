// G2 (audit C07) — the JSON-RPC smoke gate must fail closed on an emptied server.
//
// Finding (Codex C07, MED; confirmed by the M4 cross-check): scripts/smoke.mjs
// accepted an empty array wherever it checked only the response shape, and
// skipped the note read, the wikilink resolution, the graph tools, the Canvas
// read and the FTS chunk read whenever the preceding list came back empty. A
// regression that empties one list or one search therefore passed `smoke` —
// a required context that release `verify` re-runs on the exact bytes.
//
// These are behavioral controls over the gate's public surface: the script's
// own exit status and PASS/FAIL transcript. The MCP server is replaced by a
// stub that answers the handshake, the tool manifest and the static registries
// the way the real server does, and answers every list and search with a
// correctly shaped EMPTY result — the regression class the finding names. The
// stub is injected through PATH: smoke spawns `node <dist>/index.js serve …`,
// so a `node` shim earlier on PATH routes that one spawn to the stub while the
// smoke process itself runs the real, unmodified script. The stub records a
// marker file, so a run that silently used the real server can never pass as a
// control.
//
// Every strict assertion the gate makes on the synthetic fixture is named by
// its own FAIL line in the negative controls, so removing any one of them from
// scripts/smoke.mjs fails this file. No list can trip two of them — the umbrella
// search's signal list and the fixture note read — so on the emptied server the
// stub also answers without a signal and returns that note without its wikilink.
//
// The populated variant is the positive control: the same stub with non-empty
// results must pass, so the negative controls can only fail for emptiness.

import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs script, no type declarations
import { createSyntheticVault } from "../scripts/synthetic-vault.mjs";

const repoRoot = path.resolve(__dirname, "..");
const distEntry = path.join(repoRoot, "dist", "index.js");
const smokeScript = path.join(repoRoot, "scripts", "smoke.mjs");
const manifestUrl = pathToFileURL(path.join(repoRoot, "dist", "tool-manifest.js")).href;
const tmpDirs: string[] = [];

// Tools whose empty answer must make the gate fail on the scan path.
const EMPTIED_SCAN_TOOLS = [
  "list_notes",
  "search_text",
  "resolve_wikilink",
  "get_backlinks",
  "dataview_query",
  "list_tags",
  "vault/info",
  "get_outbound_links",
  "find_similar",
  "get_note_neighbors",
  "stats",
  "list_canvases",
  "read_canvas",
  "semantic_search",
  "obsidian_search"
];
// The FTS-only surface: the search itself and the chunk resource it used to skip.
const EMPTIED_FTS_TOOLS = ["full_text_search", "obsidian://chunk"];
// Strict assertions that a tool prefix above does not single out — where two
// strict checks share one tool — and the fixture note read. Each is named by
// its exact label, so its own removal from the gate fails the control.
const EMPTIED_SCAN_LABELS = [
  "read_note round-trip",
  "get_note_neighbors finds at least one inbound link",
  "get_note_neighbors finds at least one outbound link",
  "stats counts at least one note",
  "stats counts at least one tag",
  "stats lists at least one tag",
  "semantic_search returns at least one match",
  "semantic_search scanned at least one document",
  "obsidian_search returns at least one match",
  "obsidian_search used at least one signal"
];
const EMPTIED_FTS_LABELS = [
  "full_text_search returns at least one match",
  "full_text_search indexed at least one chunk"
];

// The gate prints `FAIL  <label> — <detail>`. Match the label up to its dash or
// the end of the line, so one label cannot be satisfied by another that starts
// with the same words.
function failLine(label: string): RegExp {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^FAIL\\s+${escaped}(?=\\s+—|$)`, "m");
}

const NODE_SHIM_SOURCE = [
  "#!/bin/sh",
  "# Route the smoke script's server spawn to the stub; every other node call runs the real binary.",
  'case "$*" in',
  '  *"/dist/index.js serve "*) exec "$SMOKE_STUB_NODE" "$SMOKE_STUB_SERVER" "$@" ;;',
  '  *) exec "$SMOKE_STUB_NODE" "$@" ;;',
  "esac",
  ""
].join("\n");

// The stub answers one JSON-RPC request per line on stdin. The tool manifest is
// the built one, so `tools/list` matches what smoke derives from it; `get_recent_edits`
// keeps one entry because the gate has always required it, and the daily-note alias
// still resolves — the emptied lists, searches, signal list and note read are the
// whole difference between the two modes.
const STUB_SERVER_SOURCE = String.raw`
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.SMOKE_STUB_MODE;
const manifestUrl = process.env.SMOKE_STUB_MANIFEST_URL;
const marker = process.env.SMOKE_STUB_MARKER;
const withFts = process.argv.includes("--persistent-index");
const { TOOL_MANIFEST } = await import(manifestUrl);
const names = TOOL_MANIFEST.filter(
  (tool) =>
    tool.gating === "always" ||
    tool.gating === "--diagnostic-search-tools" ||
    (withFts && tool.gating.includes("--persistent-index"))
)
  .map((tool) => tool.name)
  .sort();
writeFileSync(marker, "stub\n");

const populated = mode === "populated";
const APOLLO = { path: "01_Projects/Apollo.md", title: "Apollo" };
const HERMES = { path: "01_Projects/Hermes.md", title: "Hermes" };
const INDEX = { path: "INDEX.md", title: "INDEX" };
const DAILY = { path: "99_Daily/2026-05-02.md", title: "2026-05-02" };
const MTIME = "2026-05-02T00:00:00.000Z";

const fullNote = (note, content, wikilinks, tags) => ({
  path: note.path,
  title: note.title,
  content,
  frontmatter: {},
  wikilinks,
  embeds: [],
  tags,
  mtime: MTIME
});
const mapNote = (note) => ({
  path: note.path,
  title: note.title,
  format: "map",
  frontmatter_keys: ["tags"],
  headings: [],
  wikilinks_count: 1,
  embeds_count: 0,
  tags: ["daily"],
  mtime: MTIME,
  byte_size: 128
});

const emptyOr = (populatedValue, emptyValue) => (populated ? populatedValue : emptyValue);

const TOOL_RESULTS = {
  obsidian_get_recent_edits: () => [{ ...APOLLO, mtime: MTIME }],
  obsidian_list_notes: () => emptyOr([APOLLO, HERMES], []),
  obsidian_search_text: () => ({
    query: "Apollo",
    mode: "scan",
    scanned_notes: populated ? 4 : 0,
    matches: emptyOr(
      [
        { ...APOLLO, score: 1, snippet: "Apollo links to [[Hermes]] and embeds ![[INDEX]]." },
        { ...INDEX, score: 0.5, snippet: "Projects: [[Apollo]] · [[Hermes]]" }
      ],
      []
    )
  }),
  obsidian_resolve_wikilink: () =>
    populated
      ? { found: true, path: HERMES.path, title: HERMES.title, content: null }
      : { found: false, path: null, title: null, content: null },
  obsidian_get_backlinks: () => emptyOr([INDEX, DAILY], []),
  obsidian_dataview_query: () => ({
    rows: emptyOr([{ "file.name": APOLLO.title }, { "file.name": HERMES.title }, { "file.name": DAILY.title }], []),
    total: populated ? 4 : 0
  }),
  obsidian_list_tags: () =>
    emptyOr(
      [
        { tag: "project", count: 2 },
        { tag: "archive", count: 1 },
        { tag: "hub", count: 1 },
        { tag: "daily", count: 1 },
        { tag: "review", count: 1 }
      ],
      []
    ),
  obsidian_get_outbound_links: () => ({
    from_path: APOLLO.path,
    from_title: APOLLO.title,
    links: emptyOr(
      [
        { target: "Hermes", kind: "wikilink", resolved_path: HERMES.path, resolved_title: HERMES.title },
        { target: "INDEX", kind: "embed", resolved_path: INDEX.path, resolved_title: INDEX.title }
      ],
      []
    )
  }),
  obsidian_get_unresolved_wikilinks: () => [],
  obsidian_stats: () => ({
    total_notes: populated ? 4 : 0,
    total_tags: populated ? 5 : 0,
    broken_wikilinks: 0,
    top_tags: emptyOr([{ tag: "project", count: 2 }], [])
  }),
  obsidian_find_similar: () => emptyOr([{ ...HERMES, score: 0.42, signals: { tags: 0.5, content: 0.3 } }], []),
  obsidian_get_note_neighbors: () => ({
    center: { ...APOLLO, tags: ["project"], mtime: MTIME },
    outbound: emptyOr([HERMES], []),
    inbound: emptyOr([INDEX, DAILY], []),
    tag_siblings: []
  }),
  obsidian_list_canvases: () => emptyOr([{ path: "Boards/Apollo Board.canvas", name: "Apollo Board", nodes: 3, edges: 1 }], []),
  obsidian_read_canvas: () => ({
    name: "Apollo Board",
    path: "Boards/Apollo Board.canvas",
    nodes: emptyOr(
      [
        { id: "n1", type: "text", text: "Apollo cluster" },
        { id: "n2", type: "file", file: APOLLO.path },
        { id: "n3", type: "link", url: "https://example.com" }
      ],
      []
    ),
    edges: emptyOr([{ id: "e1", fromNode: "n1", toNode: "n2" }], []),
    summary: populated ? { text: 1, file: 1, link: 1 } : { text: 0, file: 0, link: 0 }
  }),
  obsidian_semantic_search: () => ({
    query: "Apollo project",
    method: "tfidf-cosine",
    matches: emptyOr([{ ...APOLLO, score: 0.9 }], []),
    total_docs: populated ? 4 : 0
  }),
  obsidian_search: () => ({
    query: "Apollo project",
    method: "rrf",
    signals_used: emptyOr(["tfidf"], []),
    matches: emptyOr([{ ...APOLLO, score: 0.03 }], [])
  }),
  obsidian_full_text_search: () => ({
    query: "Apollo",
    matches: emptyOr([{ chunk_index: 0, rel_path: APOLLO.path, score: -1.2, snippet: "Apollo links to [[Hermes]]" }], []),
    total_chunks: populated ? 9 : 0,
    total_files: populated ? 4 : 0,
    applied_filters: {}
  })
};

function readNote(args) {
  if (typeof args.title === "string") return mapNote(DAILY);
  if (args.path === APOLLO.path) {
    return populated
      ? fullNote(APOLLO, "Apollo links to [[Hermes]] and embeds ![[INDEX]].\n", [{ target: "Hermes" }], ["project"])
      : fullNote(APOLLO, "", [], []);
  }
  if (args.path === HERMES.path) {
    return fullNote(HERMES, "Hermes mentions search-target-ABC inline.\n#review\n", [], ["project", "archive", "review"]);
  }
  return fullNote({ path: String(args.path), title: "Unknown" }, "", [], []);
}

function callTool(params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  let payload = null;
  if (name === "obsidian_read_note") payload = readNote(args);
  else if (typeof name === "string" && Object.hasOwn(TOOL_RESULTS, name)) payload = TOOL_RESULTS[name](args);
  if (payload === null) {
    return { isError: true, content: [{ type: "text", text: "stub: unknown tool " + String(name) }] };
  }
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function readResource(uri) {
  if (uri === "obsidian://vault/info") {
    const info = { root: "/stub", note_count: populated ? 4 : 0, write_enabled: false, version: "4.0.0" };
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(info) }] };
  }
  if (typeof uri === "string" && uri.startsWith("obsidian://chunk/")) {
    const chunk = populated
      ? { content: "Apollo links to [[Hermes]] and embeds ![[INDEX]].\n", line_start: 6, line_end: 6 }
      : { content: "", line_start: 0, line_end: 0 };
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(chunk) }] };
  }
  return { contents: [] };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object" || message.id === undefined) return;
  let result = {};
  if (message.method === "initialize") {
    result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: "enquire", version: "4.0.0" }
    };
  } else if (message.method === "tools/list") {
    const tools = names.map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true }
    }));
    result = { tools };
  } else if (message.method === "prompts/list") {
    const prompts = Array.from({ length: 19 }, (_, index) => ({ name: "stub_prompt_" + index, description: "stub" }));
    result = { prompts };
  } else if (message.method === "resources/list") {
    result = { resources: [{ uri: "obsidian://vault/info", name: "Vault info", mimeType: "application/json" }] };
  } else if (message.method === "resources/templates/list") {
    const resourceTemplates = [{ uriTemplate: "obsidian://note/{+notePath}", name: "Vault note" }];
    if (withFts) resourceTemplates.push({ uriTemplate: "obsidian://chunk/{chunkIndex}/{+notePath}", name: "Vault chunks" });
    result = { resourceTemplates };
  } else if (message.method === "resources/read") {
    result = readResource(message.params && message.params.uri);
  } else if (message.method === "tools/call") {
    result = callTool(message.params);
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
});
`;

interface SmokeRun {
  readonly status: number | null;
  readonly output: string;
  readonly stubUsed: boolean;
}

async function runSmoke(mode: "empty" | "populated", variant: "scan" | "fts"): Promise<SmokeRun> {
  const vault = (await createSyntheticVault()) as string;
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "smoke-empty-stub-"));
  tmpDirs.push(vault, workDir);
  const stubServer = path.join(workDir, "stub-server.mjs");
  const marker = path.join(workDir, "stub-marker");
  const shimDir = path.join(workDir, "bin");
  const shim = path.join(shimDir, "node");
  await fs.mkdir(shimDir);
  await fs.writeFile(stubServer, STUB_SERVER_SOURCE);
  await fs.writeFile(shim, NODE_SHIM_SOURCE, { mode: 0o755 });
  await fs.chmod(shim, 0o755);
  const smokeArgs = [smokeScript, vault, "--skip-http"];
  if (variant === "fts") smokeArgs.push("--with-fts");
  const run = spawnSync(process.execPath, smokeArgs, {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
      SMOKE_STUB_MANIFEST_URL: manifestUrl,
      SMOKE_STUB_MARKER: marker,
      SMOKE_STUB_MODE: mode,
      SMOKE_STUB_NODE: process.execPath,
      SMOKE_STUB_SERVER: stubServer
    },
    encoding: "utf8",
    timeout: 60_000
  });
  return { status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}`, stubUsed: existsSync(marker) };
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("smoke gate on an emptied server (audit C07)", () => {
  it("NEGATIVE — the scan path fails when every list and search is empty", async (ctx) => {
    if (!existsSync(distEntry)) return ctx.skip();
    const run = await runSmoke("empty", "scan");
    expect(run.stubUsed, `the stub server never answered:\n${run.output}`).toBe(true);
    expect(run.status, `smoke accepted a server whose lists and searches are empty:\n${run.output}`).not.toBe(0);
    for (const tool of EMPTIED_SCAN_TOOLS) {
      expect(run.output, `no FAIL line names ${tool}:\n${run.output}`).toMatch(new RegExp(`^FAIL\\s+${tool}`, "m"));
    }
    for (const label of EMPTIED_SCAN_LABELS) {
      expect(run.output, `no FAIL line names "${label}":\n${run.output}`).toMatch(failLine(label));
    }
  }, 90_000);

  it("NEGATIVE — the FTS path fails when the index search is empty and the chunk read is skipped", async (ctx) => {
    if (!existsSync(distEntry)) return ctx.skip();
    const run = await runSmoke("empty", "fts");
    expect(run.stubUsed, `the stub server never answered:\n${run.output}`).toBe(true);
    expect(run.status, `smoke accepted a server whose index search is empty:\n${run.output}`).not.toBe(0);
    for (const tool of EMPTIED_FTS_TOOLS) {
      expect(run.output, `no FAIL line names ${tool}:\n${run.output}`).toMatch(new RegExp(`^FAIL\\s+${tool}`, "m"));
    }
    for (const label of EMPTIED_FTS_LABELS) {
      expect(run.output, `no FAIL line names "${label}":\n${run.output}`).toMatch(failLine(label));
    }
  }, 90_000);

  it("POSITIVE — the same stub with populated results passes both variants", async (ctx) => {
    if (!existsSync(distEntry)) return ctx.skip();
    for (const variant of ["scan", "fts"] as const) {
      const run = await runSmoke("populated", variant);
      expect(run.stubUsed, `the stub server never answered (${variant}):\n${run.output}`).toBe(true);
      expect(run.status, `smoke rejected a populated server (${variant}):\n${run.output}`).toBe(0);
      expect(run.output).toContain("All smoke checks passed.");
    }
  }, 120_000);
});
