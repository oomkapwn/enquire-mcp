import { promises as fs } from "node:fs";
import * as path from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const templateDir = path.resolve(__dirname, "../.github/ISSUE_TEMPLATE");

// GitHub silently hides an issue form whose YAML does not parse: the bug
// report form disappeared from the chooser because one unquoted description
// contained `fatal: …`. Every template must stay valid YAML.
describe("issue templates", () => {
  it("parse as YAML, and every form declares name, description and body", async () => {
    const files = (await fs.readdir(templateDir)).filter((f) => f.endsWith(".yml"));
    expect(files).toContain("bug_report.yml");
    for (const file of files) {
      const doc = load(await fs.readFile(path.join(templateDir, file), "utf8")) as
        | { name?: string; description?: string; body?: unknown }
        | undefined;
      expect(doc, `${file} does not parse`).toBeTruthy();
      if (file === "config.yml") continue;
      expect(doc?.name, file).toBeTruthy();
      expect(doc?.description, file).toBeTruthy();
      expect(Array.isArray(doc?.body), `${file} has no body list`).toBe(true);
    }
  });
});
