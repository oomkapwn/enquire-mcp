// Runner-side assertions for the required `docker` gate (audit B-11 ≡ C06).
//
// The two probes of the `docker` job used to accept a substring: `grep -qi
// 'serve'` matched the word "server" in the program description, and
// `grep -q '"obsidian_search"'` matched that name anywhere on stdout — inside
// an error, or in an answer to another request id. This module reads what the
// image printed and checks the structure instead:
//
//   node scripts/lib/docker-smoke-assert.mjs help        # the captured --help on stdin
//   node scripts/lib/docker-smoke-assert.mjs tools-list  # the captured JSON-RPC stdout on stdin
//
// It prints one `::error::` line per problem on stderr and exits 1; it prints
// nothing and exits 0 when the probe holds. Every check fails closed: no input,
// a line that is not a JSON-RPC message, a missing answer and an `error` answer
// are all problems.
import { isEntrypoint } from "./entrypoint.mjs";

// A command entry as Commander prints it: at least two spaces of indent, the
// command name, its bracketed arguments, then at least two spaces before the
// description (or the end of the line). `serve-http` and the word `server` are
// not entries, and neither is a sentence that starts with the word `serve`
// followed by one space: a wrapped description line in Commander's help is
// indented to the description column and continues with a single space.
const SERVE_COMMAND_ENTRY = /^[ \t]{2,}serve(?:[ \t]+\[[^\]]*\]|[ \t]+<[^>]*>)*(?:[ \t]{2,}\S.*)?[ \t]*$/u;

/**
 * Problems that keep a captured `--help` from proving the `serve` command exists.
 *
 * @param {string} helpText the image's `--help` output
 * @returns {string[]} empty when the `serve` command entry is listed
 */
export function serveCommandProblems(helpText) {
  if (typeof helpText !== "string" || helpText.trim() === "") return ["the image printed no --help output"];
  const listed = helpText.split(/\r?\n/u).some((line) => SERVE_COMMAND_ENTRY.test(line));
  return listed ? [] : ["--help does not list the serve subcommand as a command entry"];
}

/**
 * Whether a JSON-RPC message carries an error.
 *
 * @param {Record<string, unknown>} message
 * @returns {boolean}
 */
function hasError(message) {
  return message.error !== undefined && message.error !== null;
}

/**
 * Problems that keep a captured stdio exchange from proving a successful
 * `initialize` + `tools/list` round trip. Every non-empty stdout line must be a
 * JSON-RPC 2.0 message; a server notification (a `method` without an `id`) is
 * not an answer and is ignored; each expected id must be answered exactly once,
 * without an `error`; the `initialize` result must name the server, and the
 * `tools/list` result must list the tool by name.
 *
 * @param {string} stdout the container's stdout, one JSON-RPC message per line
 * @param {{ initializeId?: number, toolsListId?: number, toolName?: string }} [expected]
 * @returns {string[]} empty when the exchange proves the tool is listed
 */
export function toolsListProblems(stdout, expected = {}) {
  const initializeId = expected.initializeId ?? 1;
  const toolsListId = expected.toolsListId ?? 2;
  const toolName = expected.toolName ?? "obsidian_search";
  if (typeof stdout !== "string" || stdout.trim() === "") return ["the container printed no JSON-RPC output"];

  const problems = [];
  const responses = new Map();
  stdout.split(/\r?\n/u).forEach((line, index) => {
    if (line.trim() === "") return;
    const where = `stdout line ${index + 1}`;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      problems.push(`${where} is not a JSON-RPC message`);
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      problems.push(`${where} is not a JSON-RPC object`);
      return;
    }
    if (message.jsonrpc !== "2.0") problems.push(`${where} is not a JSON-RPC 2.0 message`);
    if (message.id === undefined) {
      if (typeof message.method !== "string") problems.push(`${where} carries no response id`);
      return;
    }
    if (!Number.isInteger(message.id)) {
      problems.push(`${where} carries a non-numeric response id`);
      return;
    }
    if (responses.has(message.id)) problems.push(`stdout carries more than one response for id ${message.id}`);
    responses.set(message.id, message);
  });

  const initialize = responses.get(initializeId);
  if (initialize === undefined) {
    problems.push(`no response for the initialize request (id ${initializeId})`);
  } else if (hasError(initialize)) {
    problems.push(`initialize (id ${initializeId}) answered with an error`);
  } else if (initialize.result === null || typeof initialize.result !== "object" || Array.isArray(initialize.result)) {
    problems.push(`initialize (id ${initializeId}) answered without a result object`);
  } else if (typeof initialize.result.serverInfo?.name !== "string" || initialize.result.serverInfo.name === "") {
    problems.push(`initialize (id ${initializeId}) answered without a server name`);
  }

  const toolsList = responses.get(toolsListId);
  if (toolsList === undefined) {
    problems.push(`no response for the tools/list request (id ${toolsListId})`);
  } else if (hasError(toolsList)) {
    problems.push(`tools/list (id ${toolsListId}) answered with an error`);
  } else {
    const result = toolsList.result;
    const tools = result === null || typeof result !== "object" || Array.isArray(result) ? null : result.tools;
    if (!Array.isArray(tools)) {
      problems.push(`tools/list (id ${toolsListId}) answered without a tools array`);
    } else if (!tools.some((tool) => tool !== null && typeof tool === "object" && tool.name === toolName)) {
      problems.push(`tools/list (id ${toolsListId}) does not list ${toolName}`);
    }
  }
  return problems;
}

/**
 * Read the whole probe input from stdin.
 *
 * @returns {Promise<string>}
 */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @returns {Promise<number>} 0 when the probe holds, 1 otherwise
 */
async function main() {
  const probe = process.argv[2];
  const input = await readStdin();
  let problems;
  if (probe === "help") problems = serveCommandProblems(input);
  else if (probe === "tools-list") problems = toolsListProblems(input);
  else problems = [`unknown probe "${probe ?? ""}" — expected "help" or "tools-list"`];
  for (const problem of problems) console.error(`::error::${problem}`);
  return problems.length > 0 ? 1 : 0;
}

if (isEntrypoint(import.meta.url)) process.exitCode = await main();
