// REVERSE MUTATION (G2) — not for merge. The substring logic the required
// `docker` gate ran before the fix, kept behind the same exports and the same
// CLI so the behavioural controls have to catch it: `serve` matches anywhere in
// the help text, and the tool name matches anywhere on stdout.
import { isEntrypoint } from "./entrypoint.mjs";

/**
 * @param {string} helpText the image's `--help` output
 * @returns {string[]}
 */
export function serveCommandProblems(helpText) {
  if (typeof helpText !== "string" || helpText.trim() === "") return ["the image printed no --help output"];
  return /serve/i.test(helpText) ? [] : ["--help does not list the serve subcommand"];
}

/**
 * @param {string} stdout the container's stdout
 * @returns {string[]}
 */
export function toolsListProblems(stdout) {
  if (typeof stdout !== "string" || stdout.trim() === "") return ["the container printed no JSON-RPC output"];
  return stdout.includes('"obsidian_search"') ? [] : ["tools/list did not return obsidian_search"];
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
