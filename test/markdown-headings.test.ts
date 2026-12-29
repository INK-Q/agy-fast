import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { extractSymbols, runReadSlices } from "../src/tools/read-slices.js";

describe("Markdown heading outlines", () => {
  it("preserves # characters that are part of the heading text", () => {
    const cases: Array<[string, string]> = [
      ["# Getting started with C#", "Getting started with C#"],
      ["## F#", "F#"],
      ["### C# and F# ###", "C# and F#"],
      ["## C# ##   ", "C#"],
      ["# Escaped \\#", "Escaped \\#"],
      ["# Normal heading ##", "Normal heading"],
      ["## Tab-separated closing\t##", "Tab-separated closing"],
      ["# Unicode 标题 #", "Unicode 标题"],
      ["# Issue #123", "Issue #123"],
    ];
    for (const [line, expected] of cases) {
      assert.deepEqual(
        extractSymbols("README.md", line).map((s) => s.name),
        [expected],
        line,
      );
      assert.deepEqual(
        extractSymbols("README.md", [line, "body"].join("\r\n")).map((s) => s.name),
        [expected],
        "CRLF: " + line,
      );
    }
  });

  it("removes closing # sequences separated from the title by whitespace", () => {
    const cases: Array<[string, string]> = [
      ["# Title ##", "Title"],
      ["## Title #", "Title"],
      ["### Title ###   ", "Title"],
      ["# Title	##	", "Title"],
      ["# foo ### b", "foo ### b"],
      ["# Title # #", "Title #"],
    ];
    for (const [line, expected] of cases) {
      assert.deepEqual(
        extractSymbols("README.md", line).map((s) => s.name),
        [expected],
        line,
      );
    }
  });

  it("preserves # characters attached to the title", () => {
    const cases: Array<[string, string]> = [
      ["# C#", "C#"],
      ["## F#", "F#"],
      ["### C###", "C###"],
      ["## C# ##", "C#"],
      ["# C# and F#", "C# and F#"],
    ];
    for (const [line, expected] of cases) {
      assert.deepEqual(
        extractSymbols("README.md", line).map((s) => s.name),
        [expected],
        line,
      );
    }
  });

  it("treats headings containing only closing markers as empty headings", () => {
    for (const line of ["# #", "# ###", "### ###", "##\t##   ", "#   "]) {
      const symbols = extractSymbols("README.md", [line, "body", "# Next"].join("\n"));
      assert.deepEqual(
        symbols.map(({ kind, name, startLine, endLine }) => ({ kind, name, startLine, endLine })),
        [
          { kind: "h" + line.match(/^#+/)![0].length, name: "", startLine: 1, endLine: 2 },
          { kind: "h1", name: "Next", startLine: 3, endLine: 3 },
        ],
        line,
      );
    }
  });

  it("reads a Markdown section by its full heading ending in #", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-md-headings-"));
    try {
      await fs.writeFile(
        path.join(dir, "languages.md"),
        [
          "# Languages",
          "## C#",
          "C# details.",
          "## F# ##",
          "F# details.",
          "## Go",
          "Go details.",
          "~~~md",
          "## Not a heading C#",
          "~~~",
        ].join("\n"),
        "utf8",
      );
      const outline = await runReadSlices({ cwd: dir, outlines: ["languages.md"] });
      assert.equal(outline.isError, false);
      assert.match(outline.text, /\[h2\] C#/);
      assert.match(outline.text, /\[h2\] F#/);

      const section = await runReadSlices({
        cwd: dir,
        symbols: [{ path: "languages.md", names: ["C#", "F#"] }],
      });
      assert.equal(section.isError, false);
      assert.doesNotMatch(section.text, /NOT FOUND/);
      assert.match(section.text, /C# details\./);
      assert.match(section.text, /F# details\./);
      assert.doesNotMatch(section.text, /Not a heading/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
