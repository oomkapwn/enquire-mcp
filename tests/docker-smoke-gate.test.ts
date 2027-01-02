// G2 (audit B-11 ≡ C06) — the required `docker` gate must prove what it claims.
//
// Finding (Codex B-11 and C06, one defect recorded twice, MED; confirmed by the
// M4 cross-check): both probes of the required `docker` job accepted a
// substring. `grep -qi 'serve'` matched the word "server" in the program
// description, so an image whose `serve` command was gone still passed; and
// `grep -q '"obsidian_search"'` matched that name anywhere on stdout, so an
// error that merely mentioned the tool — or an answer to another request id —
// passed as a successful `tools/list`.
//
// These are behavioral controls over the gate's own public surface: the exit
// status and annotations of the two workflow steps, executed exactly as
// `.github/workflows/ci.yml` declares them, against a stub `docker` that
// impersonates a broken image. A regression to a substring probe fails here
// without any text analysis, because the step itself runs.

import { spawnSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { load } from "js-yaml";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..");
const ciText = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
const CLI_STEP = "CLI smoke — the bin runs inside the image";
const MCP_STEP = "MCP tools/list smoke — stdio introspection (what Glama does)";
const tmpDirs: string[] = [];

interface WorkflowStep {
  readonly name?: unknown;
  readonly run?: unknown;
}

interface StepRun {
  readonly status: number | null;
  readonly output: string;
}

// The stub impersonates the image. `--help` prints the scenario's help text;
// the stdio probe answers the JSON-RPC lines the step feeds on stdin with the
// scenario's responses and writes nothing else.
const DOCKER_STUB_SOURCE = String.raw`
const scenario = process.env.DOCKER_STUB_SCENARIO;
const args = process.argv.slice(2);

const HELP_LINES = {
  healthy: [
    "Usage: enquire-mcp [options] [command]",
    "",
    "enquire — MCP server for Obsidian vaults. Named after Tim Berners-Lee's 1980 prototype of the WWW.",
    "",
    "Options:",
    "  -V, --version   output the version number",
    "  -h, --help      display help for command",
    "",
    "Commands:",
    "  serve [options]       Start the MCP server over stdio (default)",
    "  serve-http [options]  Start the MCP server over HTTP (Streamable HTTP transport).",
    "  gen-token             Generate a fresh 32-byte base64url bearer token for serve-http --bearer-token.",
    "  help [command]        display help for command"
  ],
  "no-serve": [
    "Usage: enquire-mcp [options] [command]",
    "",
    "enquire — MCP server for Obsidian vaults. Named after Tim Berners-Lee's 1980 prototype of the WWW.",
    "",
    "Options:",
    "  -V, --version   output the version number",
    "  -h, --help      display help for command",
    "",
    "Commands:",
    "  serve-http [options]  Start the MCP server over HTTP (Streamable HTTP transport).",
    "  gen-token             Generate a fresh 32-byte base64url bearer token for serve-http --bearer-token.",
    "  help [command]        display help for command"
  ]
};

if (args.includes("--help")) {
  const lines = HELP_LINES[scenario] || HELP_LINES.healthy;
  process.stdout.write(lines.join("\n") + "\n", () => process.exit(0));
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("end", () => {
    const ids = [];
    for (const line of input.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const message = JSON.parse(line);
        if (message.id !== undefined) ids.push(message.id);
      } catch {
        // a malformed request is not what this stub is here to test
      }
    }
    const responses = [];
    if (ids.includes(1)) {
      const initialize = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "enquire", version: "4.0.0" } };
      responses.push({ jsonrpc: "2.0", id: 1, result: initialize });
    }
    if (scenario === "healthy" && ids.includes(2)) {
      responses.push({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "obsidian_read_note" }, { name: "obsidian_search" }] } });
    }
    if (scenario === "error-mentions-tool" && ids.includes(2)) {
      const error = { code: -32602, message: "unknown tool", data: { name: "obsidian_search" } };
      responses.push({ jsonrpc: "2.0", id: 2, error });
    }
    if (scenario === "id-mismatch") {
      responses.push({ jsonrpc: "2.0", id: 3, result: { tools: [{ name: "obsidian_search" }] } });
    }
    process.stdout.write(responses.map((response) => JSON.stringify(response)).join("\n") + "\n");
  });
}
`;

const DOCKER_SHIM_SOURCE = ["#!/bin/sh", 'exec "$DOCKER_STUB_NODE" "$DOCKER_STUB_SCRIPT" "$@"', ""].join("\n");

// A minimal `timeout` so the harness behaves the same on every POSIX runner:
// drop the options and the duration, then run the command.
const TIMEOUT_SHIM_SOURCE = [
  "#!/bin/sh",
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  "    --kill-after=*|--signal=*) shift ;;",
  "    --kill-after|-k|--signal|-s) shift; shift ;;",
  "    --) shift; break ;;",
  "    -*) shift ;;",
  "    *) break ;;",
  "  esac",
  "done",
  'if [ "$#" -gt 0 ]; then shift; fi',
  'exec "$@"',
  ""
].join("\n");

const SHIMS = { docker: DOCKER_SHIM_SOURCE, timeout: TIMEOUT_SHIM_SOURCE };

function dockerStepRun(name: string): string {
  const document = load(ciText) as { jobs?: { docker?: { steps?: WorkflowStep[] } } };
  const steps = document.jobs?.docker?.steps ?? [];
  const step = steps.find((candidate) => candidate.name === name);
  if (step === undefined || typeof step.run !== "string") {
    throw new Error(`the docker job has no runnable step named "${name}"`);
  }
  return step.run;
}

async function runDockerStep(stepName: string, scenario: string): Promise<StepRun> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docker-gate-stub-"));
  tmpDirs.push(dir);
  const stubScript = path.join(dir, "docker-stub.mjs");
  const binDir = path.join(dir, "bin");
  const stepScript = path.join(dir, "step.sh");
  await fs.mkdir(binDir);
  await fs.writeFile(stubScript, DOCKER_STUB_SOURCE);
  for (const [name, source] of Object.entries(SHIMS)) {
    const shim = path.join(binDir, name);
    await fs.writeFile(shim, source, { mode: 0o755 });
    await fs.chmod(shim, 0o755);
  }
  await fs.writeFile(stepScript, dockerStepRun(stepName));
  const run = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", stepScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      BASH_ENV: "",
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      DOCKER_STUB_NODE: process.execPath,
      DOCKER_STUB_SCENARIO: scenario,
      DOCKER_STUB_SCRIPT: stubScript
    },
    encoding: "utf8",
    timeout: 60_000
  });
  return { status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("docker gate probes (audit B-11 / C06)", () => {
  it("NEGATIVE — the CLI probe rejects an image whose --help has no serve command", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const run = await runDockerStep(CLI_STEP, "no-serve");
    expect(run.status, `the CLI probe accepted an image without the serve command:\n${run.output}`).not.toBe(0);
    expect(run.output).toContain("::error::");
    expect(run.output).not.toContain("OK — bin runs in image");
  }, 60_000);

  it("NEGATIVE — the MCP probe rejects a tools/list error that only mentions obsidian_search", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const run = await runDockerStep(MCP_STEP, "error-mentions-tool");
    expect(run.status, `the MCP probe accepted an error that mentions obsidian_search:\n${run.output}`).not.toBe(0);
    expect(run.output).toContain("::error::");
    expect(run.output).not.toContain("OK — tools/list returned obsidian_search");
  }, 60_000);

  it("NEGATIVE — the MCP probe rejects an answer whose id is not the tools/list id", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const run = await runDockerStep(MCP_STEP, "id-mismatch");
    expect(run.status, `the MCP probe accepted an answer to another request id:\n${run.output}`).not.toBe(0);
    expect(run.output).toContain("::error::");
    expect(run.output).not.toContain("OK — tools/list returned obsidian_search");
  }, 60_000);

  it("POSITIVE — both probes accept a healthy image", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const cli = await runDockerStep(CLI_STEP, "healthy");
    expect(cli.status, `the CLI probe rejected a healthy image:\n${cli.output}`).toBe(0);
    expect(cli.output).toContain("OK — bin runs in image; --help lists serve");
    const mcp = await runDockerStep(MCP_STEP, "healthy");
    expect(mcp.status, `the MCP probe rejected a healthy image:\n${mcp.output}`).toBe(0);
    expect(mcp.output).toContain("OK — tools/list returned obsidian_search over stdio");
  }, 60_000);
});
