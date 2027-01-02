// G2 (audit B-11 ≡ C06) — controls for the runner-side assertion module the
// required `docker` job calls instead of matching substrings in the image's
// output. Every rejection below is a shape the two `grep` probes accepted.

import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — executable .mjs module without declarations; this test uses its pure core.
import { serveCommandProblems, toolsListProblems } from "../scripts/lib/docker-smoke-assert.mjs";

const repoRoot = path.resolve(__dirname, "..");
const modulePath = path.join(repoRoot, "scripts", "lib", "docker-smoke-assert.mjs");

const HEALTHY_HELP = [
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
].join("\n");

// The same program with the `serve` command gone: the word "server" is still there.
const HELP_WITHOUT_SERVE = [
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
].join("\n");

const INITIALIZE_RESULT = {
  protocolVersion: "2024-11-05",
  capabilities: {},
  serverInfo: { name: "enquire", version: "4.0.0" }
};
const TOOLS_RESULT = { tools: [{ name: "obsidian_read_note" }, { name: "obsidian_search" }] };

function rpcLines(...messages: unknown[]): string {
  return `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`;
}

describe("docker smoke assertion module (audit B-11 / C06)", () => {
  it("accepts a --help that lists the serve command", () => {
    expect(serveCommandProblems(HEALTHY_HELP)).toEqual([]);
    expect(serveCommandProblems("Commands:\n  serve\n")).toEqual([]);
    expect(serveCommandProblems("Commands:\n  serve [options]  Start the MCP server over stdio\n")).toEqual([]);
  });

  it("NEGATIVE — the word server in the description is not the serve command", () => {
    const problems = serveCommandProblems(HELP_WITHOUT_SERVE);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/does not list the serve subcommand/);
  });

  it("NEGATIVE — serve-http alone, a wrapped sentence and empty output are not the serve command", () => {
    const httpOnly = "Commands:\n  serve-http [options]  Start the MCP server over HTTP\n";
    expect(serveCommandProblems(httpOnly)).toHaveLength(1);
    expect(serveCommandProblems("  serve your vault over stdio\n")).toHaveLength(1);
    const wrapped =
      "Commands:\n  serve-http [options]  Start the MCP server over HTTP\n                 serve your vault\n";
    expect(serveCommandProblems(wrapped)).toHaveLength(1);
    expect(serveCommandProblems("")).toEqual(["the image printed no --help output"]);
    expect(serveCommandProblems("   \n")).toEqual(["the image printed no --help output"]);
  });

  it("accepts a successful initialize and tools/list exchange", () => {
    const stdout = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(stdout)).toEqual([]);
  });

  it("NEGATIVE — obsidian_search inside an error is not a listed tool", () => {
    const stdout = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "tool obsidian_search is not registered" } }
    );
    expect(toolsListProblems(stdout)).toEqual(["tools/list (id 2) answered with an error"]);
  });

  it("NEGATIVE — an answer to another id is not the tools/list answer", () => {
    const stdout = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 3, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(stdout)).toEqual(["no response for the tools/list request (id 2)"]);
  });

  it("NEGATIVE — a failed initialize, a missing tool, malformed messages and empty stdout fail closed", () => {
    const failedInitialize = rpcLines(
      { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(failedInitialize)).toContain("initialize (id 1) answered with an error");
    const missingTool = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "obsidian_read_note" }] } }
    );
    expect(toolsListProblems(missingTool)).toContain("tools/list (id 2) does not list obsidian_search");
    const healthy = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    const noisy = `${healthy}noise "obsidian_search"\n`;
    expect(toolsListProblems(noisy)).toContain("stdout line 3 is not a JSON-RPC message");
    expect(toolsListProblems(`${healthy}42\n`)).toContain("stdout line 3 is not a JSON-RPC object");
    const duplicate = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(duplicate)).toContain("stdout carries more than one response for id 1");
    const wrongVersion = rpcLines(
      { jsonrpc: "1.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(wrongVersion)).toContain("stdout line 1 is not a JSON-RPC 2.0 message");
    const stringId = rpcLines(
      { jsonrpc: "2.0", id: "1", result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(stringId)).toContain("stdout line 1 carries a non-numeric response id");
    const nameless = rpcLines(
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    expect(toolsListProblems(nameless)).toContain("initialize (id 1) answered without a server name");
    const noTools = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: {} }
    );
    expect(toolsListProblems(noTools)).toContain("tools/list (id 2) answered without a tools array");
    expect(toolsListProblems("")).toEqual(["the container printed no JSON-RPC output"]);
  });

  it("the CLI annotates a broken probe, stays silent on a healthy one and refuses an unknown probe", () => {
    const healthy = rpcLines(
      { jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT },
      { jsonrpc: "2.0", id: 2, result: TOOLS_RESULT }
    );
    const healthyRun = spawnSync(process.execPath, [modulePath, "tools-list"], { input: healthy, encoding: "utf8" });
    expect(healthyRun.status, healthyRun.stderr).toBe(0);
    expect(healthyRun.stderr).toBe("");
    const broken = spawnSync(process.execPath, [modulePath, "help"], { input: HELP_WITHOUT_SERVE, encoding: "utf8" });
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain("::error::--help does not list the serve subcommand");
    const unknownRun = spawnSync(process.execPath, [modulePath], { input: "", encoding: "utf8" });
    expect(unknownRun.status).toBe(1);
    expect(unknownRun.stderr).toContain("::error::");
  });
});
