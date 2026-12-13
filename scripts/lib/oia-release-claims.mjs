function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function stripHeredocBodies(source) {
  const output = [];
  const pending = [];
  for (const line of source.split("\n")) {
    const active = pending[0];
    if (active !== undefined) {
      const candidate = active.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === active.delimiter) pending.shift();
      continue;
    }
    output.push(line);
    for (const match of line.matchAll(/<<(-)?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/gu)) {
      pending.push({ delimiter: match[3], stripTabs: match[1] === "-" });
    }
  }
  return output.join("\n");
}

/** Tokenize executable shell commands while ignoring comments and heredoc bodies. */
export function shellCommandTokens(source) {
  const commands = [];
  let command = [];
  let token = "";
  let quote = null;
  const input = stripHeredocBodies(source);

  const endToken = () => {
    if (token.length > 0) command.push(token);
    token = "";
  };
  const endCommand = () => {
    endToken();
    if (command.length > 0) commands.push(command);
    command = [];
  };

  for (let index = 0; index < input.length; index++) {
    const character = input[index] ?? "";
    const next = input[index + 1] ?? "";
    if (quote === "single") {
      if (character === "'") quote = null;
      else token += character;
      continue;
    }
    if (quote === "double") {
      if (character === '"') {
        quote = null;
      } else if (character === "\\" && next === "\n") {
        index++;
      } else if (character === "\\" && ['"', "\\", "$", "`"].includes(next)) {
        token += next;
        index++;
      } else {
        token += character;
      }
      continue;
    }

    if (character === "'") {
      quote = "single";
      continue;
    }
    if (character === '"') {
      quote = "double";
      continue;
    }
    if (character === "\\" && next === "\n") {
      index++;
      continue;
    }
    if (character === "\\" && next.length > 0) {
      token += next;
      index++;
      continue;
    }
    if (character === "#" && token.length === 0) {
      while (index + 1 < input.length && input[index + 1] !== "\n") index++;
      continue;
    }
    if (character === " " || character === "\t" || character === "\r") {
      endToken();
      continue;
    }
    if (character === "\n" || character === ";" || character === "(" || character === ")") {
      endCommand();
      continue;
    }
    if ((character === "&" && next === "&") || (character === "|" && next === "|")) {
      endCommand();
      index++;
      continue;
    }
    if (character === "|" || character === "&") {
      endCommand();
      continue;
    }
    token += character;
  }
  endCommand();
  return commands;
}

function executableName(token) {
  return token.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? "";
}

function isAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token);
}

function isEnvExecutable(token) {
  return executableName(token) === "env";
}

function isTimeoutExecutable(token) {
  return token === "$TIMEOUT_BIN" || /^\$\{TIMEOUT_BIN\}$/u.test(token) || executableName(token) === "timeout";
}

function isNpmExecutable(token) {
  if (token === "$NPM_BIN" || /^\$\{NPM_BIN\}$/u.test(token)) return true;
  return /^(?:npm|npm\.cmd|npm\.exe|npm\.ps1)$/u.test(executableName(token));
}

function npmExecutableIndex(tokens) {
  let index = 0;
  while (isAssignment(tokens[index] ?? "")) index++;

  if (isEnvExecutable(tokens[index] ?? "")) {
    index++;
    while (index < tokens.length) {
      const token = tokens[index] ?? "";
      if (isAssignment(token) || token.startsWith("-") || /^\$\{[A-Za-z_][A-Za-z0-9_]*\[@\]\}$/u.test(token)) {
        index++;
        continue;
      }
      break;
    }
  }

  if (isTimeoutExecutable(tokens[index] ?? "")) {
    index++;
    while ((tokens[index] ?? "").startsWith("-")) index++;
    if (index >= tokens.length) return -1;
    index++; // timeout duration
  }

  return isNpmExecutable(tokens[index] ?? "") ? index : -1;
}

function jobNeeds(job, dependency) {
  if (typeof job.needs === "string") return job.needs === dependency;
  return Array.isArray(job.needs) && job.needs.includes(dependency);
}

const PUBLICATION_JOB_PATTERN = /(?:^|[_-])(?:publish|registry)(?:$|[_-])/iu;
const PUBLICATION_ENVIRONMENT_PATTERN = /(?:npm|registry)/iu;

/**
 * Inspect the release workflow's distribution chain from executable YAML
 * semantics rather than comments or regex matches elsewhere in the file.
 *
 * npm publication and MCP Registry publication are retired, so the release must
 * stay GitHub-only: exactly one `verify` job that assembles the canonical
 * handoff and one `github_release` job that publishes it. Every path that would
 * publish outside GitHub Releases fails closed here — an `npm publish` command,
 * an MCP Registry publisher or API call, an OIDC `id-token: write` grant, a
 * repository-secret reference, a publication job, or a publication environment.
 *
 * @param {unknown} workflowValue Parsed `.github/workflows/release.yml` document.
 * @returns {{
 *   externalPublishCommandCount: number,
 *   registryPublishCommandCount: number,
 *   publicationJobCount: number,
 *   idTokenWriteJobCount: number,
 *   secretReferenceCount: number,
 *   problems: string[]
 * }} Observed counts plus every structural problem.
 * @example
 * inspectReleaseDistributionWorkflow({ jobs: { verify: {}, github_release: { needs: ["verify"] } } });
 */
export function inspectReleaseDistributionWorkflow(workflowValue) {
  const workflow = asRecord(workflowValue);
  const jobs = asRecord(workflow?.jobs);
  const problems = [];
  if (workflow === null || jobs === null) {
    return {
      externalPublishCommandCount: 0,
      registryPublishCommandCount: 0,
      publicationJobCount: 0,
      idTokenWriteJobCount: 0,
      secretReferenceCount: 0,
      problems: ["release workflow must contain one jobs mapping with the verify and github_release jobs"]
    };
  }

  const jobNames = Object.keys(jobs);
  const publicationJobs = jobNames.filter((name) => PUBLICATION_JOB_PATTERN.test(name));
  for (const name of publicationJobs) {
    problems.push(`release workflow must not contain an external publication job (jobs.${name})`);
  }
  const sortedJobNames = [...jobNames].sort();
  if (JSON.stringify(sortedJobNames) !== JSON.stringify(["github_release", "verify"])) {
    problems.push(
      `release workflow must contain exactly the github_release and verify jobs, found ${JSON.stringify(sortedJobNames)}`
    );
  }

  let externalPublishCommandCount = 0;
  let registryPublishCommandCount = 0;
  let idTokenWriteJobCount = 0;
  let secretReferenceCount = 0;

  const workflowPermissions = asRecord(workflow.permissions);
  if (workflowPermissions?.["id-token"] === "write") {
    idTokenWriteJobCount += 1;
    problems.push(
      "release workflow must not grant workflow-level id-token: write (no OIDC publication authority remains)"
    );
  }

  for (const [jobName, value] of Object.entries(jobs)) {
    const job = asRecord(value);
    if (job === null) {
      problems.push(`jobs.${jobName} must be a mapping`);
      continue;
    }
    const permissions = asRecord(job.permissions ?? workflow.permissions);
    if (permissions?.["id-token"] === "write") {
      idTokenWriteJobCount += 1;
      problems.push(`jobs.${jobName} must not grant id-token: write (no OIDC publication authority remains)`);
    }
    const serialized = JSON.stringify(job);
    const secretReferences = [...new Set(serialized.match(/secrets\.[A-Za-z_][A-Za-z0-9_]*/gu) ?? [])];
    if (secretReferences.length > 0) {
      secretReferenceCount += secretReferences.length;
      problems.push(`jobs.${jobName} must not reference repository secrets (${secretReferences.join(", ")})`);
    }
    const environment = job.environment;
    const environmentName = typeof environment === "string" ? environment : asRecord(environment)?.name;
    if (typeof environmentName === "string" && PUBLICATION_ENVIRONMENT_PATTERN.test(environmentName)) {
      problems.push(`jobs.${jobName} must not use a publication environment (${environmentName})`);
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const stepValue of steps) {
      const step = asRecord(stepValue);
      if (step === null || typeof step.run !== "string") continue;
      for (const tokens of shellCommandTokens(step.run)) {
        const executableIndex = npmExecutableIndex(tokens);
        if (executableIndex >= 0 && tokens[executableIndex + 1] === "publish") {
          externalPublishCommandCount += 1;
          problems.push(
            `jobs.${jobName} must not execute an npm publish command (${tokens.slice(executableIndex, executableIndex + 3).join(" ")})`
          );
        }
        if (executableName(tokens[0] ?? "") === "mcp-publisher") {
          registryPublishCommandCount += 1;
          problems.push(`jobs.${jobName} must not execute an MCP Registry publisher (${tokens[0]})`);
        }
      }
      if (/registry\.modelcontextprotocol\.io/iu.test(step.run)) {
        registryPublishCommandCount += 1;
        problems.push(`jobs.${jobName} must not call the MCP Registry API`);
      }
    }
  }

  const verify = asRecord(jobs.verify);
  const githubRelease = asRecord(jobs.github_release);
  if (verify === null) problems.push("release workflow must contain one jobs.verify mapping");
  if (githubRelease === null) {
    problems.push("release workflow must contain one jobs.github_release mapping");
  } else {
    if (!jobNeeds(githubRelease, "verify")) {
      problems.push("jobs.github_release must depend on the exact verify handoff");
    }
    const condition = typeof githubRelease.if === "string" ? githubRelease.if : "";
    if (!condition.includes("needs.verify.result == 'success'")) {
      problems.push("jobs.github_release must run only after a successful verify job");
    }
  }

  return {
    externalPublishCommandCount,
    registryPublishCommandCount,
    publicationJobCount: publicationJobs.length,
    idTokenWriteJobCount,
    secretReferenceCount,
    problems
  };
}
