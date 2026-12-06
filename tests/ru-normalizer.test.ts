import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isEligibleRussianToken,
  RUSSIAN_ANALYZER_VERSION,
  ruFold,
  ruStem,
  russianDerivedKeys
} from "../src/ru-normalizer.js";

// The oracle is the official Snowball Russian corpus (snowballstem/snowball-data,
// BSD-3, licence text vendored as COPYING). The three digests pin the vendored
// bytes, so a silent corpus swap cannot turn the oracle into a tautology.
const corpusDirectory = path.join(__dirname, "fixtures", "snowball-russian");
const VOC_SHA256 = "6e4cd2ed5c908fe3d4cabaa74a088d9043cb626417c1eadc2c157cafbf9772a0";
const OUTPUT_SHA256 = "c6265f9071e41b24590d567ea69181f5781790930907c77b28044f1d71b1bab3";
const COPYING_SHA256 = "359c9dc0eadeec2a4376cefd12cab1cb7cdedc3b064fac3075c04e916de05a19";
const CORPUS_LINES = 49785;

function corpusBytes(name: string): Buffer {
  return readFileSync(path.join(corpusDirectory, name));
}

function corpusLines(name: string): string[] {
  const lines = corpusBytes(name).toString("utf8").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

describe("Russian lexical normalizer (5j.1)", () => {
  it("pins the vendored official Snowball Russian corpus by SHA-256 and line count", () => {
    expect(createHash("sha256").update(corpusBytes("voc.txt")).digest("hex")).toBe(VOC_SHA256);
    expect(createHash("sha256").update(corpusBytes("output.txt")).digest("hex")).toBe(OUTPUT_SHA256);
    expect(createHash("sha256").update(corpusBytes("COPYING")).digest("hex")).toBe(COPYING_SHA256);
    expect(corpusLines("voc.txt").length).toBe(CORPUS_LINES);
    expect(corpusLines("output.txt").length).toBe(CORPUS_LINES);
  });

  it("stems every word of the official corpus to the official output", () => {
    const voc = corpusLines("voc.txt");
    const output = corpusLines("output.txt");
    const mismatches: string[] = [];
    for (let index = 0; index < voc.length; index += 1) {
      const word = voc[index] ?? "";
      const expected = output[index] ?? "";
      const actual = ruStem(word);
      if (actual !== expected) {
        mismatches.push(`line ${index + 1}: ${word} → ${actual}, expected ${expected}`);
        if (mismatches.length >= 5) break;
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("folds ё to е, and the corpus proves the fold reaches the stem", () => {
    expect(ruFold("актёр")).toBe("актер");
    expect(ruFold("берёза")).toBe("береза");
    expect(ruStem("актёр")).toBe("актер");
    expect(ruStem("берёза")).toBe("берез");
    expect(ruStem("ёлка")).toBe("елк");
    const voc = corpusLines("voc.txt");
    const output = corpusLines("output.txt");
    let checked = 0;
    for (let index = 0; index < voc.length; index += 1) {
      const word = voc[index] ?? "";
      if (!word.includes("ё")) continue;
      checked += 1;
      const stem = ruStem(word);
      expect(stem).toBe(output[index]);
      expect(stem.includes("ё")).toBe(false);
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("derives at most two keys per eligible token, and none for an ineligible one", () => {
    expect(russianDerivedKeys("абонировался")).toEqual(["абонирова"]);
    expect(russianDerivedKeys("АБОНИРОВАЛСЯ")).toEqual(["абонирова"]);
    expect(russianDerivedKeys("актёр")).toEqual(["актер"]);
    expect(russianDerivedKeys("берёза")).toEqual(["береза", "берез"]);
    expect(russianDerivedKeys("проекты")).toEqual(["проект"]);
    expect(russianDerivedKeys("август")).toEqual([]);
    expect(russianDerivedKeys("пр")).toEqual([]);
    expect(russianDerivedKeys("project")).toEqual([]);
    expect(russianDerivedKeys("проект2")).toEqual([]);
    expect(russianDerivedKeys("їжак")).toEqual([]);
    const voc = corpusLines("voc.txt");
    const output = corpusLines("output.txt");
    for (let index = 0; index < voc.length; index += 1) {
      const word = voc[index] ?? "";
      if (!isEligibleRussianToken(word)) continue;
      const keys = russianDerivedKeys(word);
      expect(keys.length).toBeLessThanOrEqual(2);
      expect(new Set(keys).size).toBe(keys.length);
      for (const key of keys) expect(key).not.toBe(word);
      const stem = output[index] ?? "";
      if (stem !== word) expect(keys).toContain(stem);
    }
  });

  it("admits only whole-Cyrillic tokens of at least three letters", () => {
    for (const token of ["проект", "ёлка", "абв", "Проект"]) {
      expect(isEligibleRussianToken(token)).toBe(true);
    }
    const rejected = ["", "а", "пр", "проект2", "project", "про ект", "про-ект", "їжак", "ґанок", "ўзор", "іграшка"];
    for (const token of rejected) {
      expect(isEligibleRussianToken(token)).toBe(false);
    }
  });

  it("is deterministic, versioned, and keeps the stemmer's documented errors", () => {
    expect(RUSSIAN_ANALYZER_VERSION).toMatch(/^snowball-russian-\d+$/);
    expect(ruStem("абонировался")).toBe(ruStem("абонировался"));
    expect(ruStem("август")).toBe("август");
    // Accepted, never patched by hand: the corpus itself expects these.
    expect(ruStem("мир")).toBe("мир");
    expect(ruStem("мира")).toBe("мир");
    expect(ruStem("мирный")).toBe("мирн");
    expect(ruStem("лук")).toBe("лук");
    expect(ruStem("иванов")).toBe("иван");
    expect(ruStem("иван")).toBe("ива");
  });
});
