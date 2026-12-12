import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  buildDiscoveryLadderRungs,
  getAreaKey,
  splitIdentifierTokens,
} from "../src/utils/smart-search.js";

describe("greeg-style facets, role counters, docs/tests demotion, and discovery ladder", () => {
  it("computes 2-level area keys and identifier splits accurately", () => {
    assert.equal(getAreaKey("packages/math-core/src/calc.ts"), "packages/math-core");
    assert.equal(getAreaKey("docs/specs/agents/plan.md"), "docs/specs");
    assert.equal(getAreaKey("src/app.ts"), "src");
    assert.equal(getAreaKey("README.md"), "(root)");

    assert.deepEqual(splitIdentifierTokens("SpawnBlocking"), ["spawn", "blocking"]);
    assert.deepEqual(splitIdentifierTokens("spawn_blocking"), ["spawn", "blocking"]);
    assert.deepEqual(splitIdentifierTokens("HTTPServerConfig"), ["http", "server", "config"]);
    assert.deepEqual(splitIdentifierTokens("calc-score"), ["calc", "score"]);

    const rungs = buildDiscoveryLadderRungs({ queryType: "symbol", pattern: "SpawnBlocking" });
    assert.deepEqual(
      rungs.map((r) => r.label),
      ["case-insensitive", "identifier-split", "substring-relax"],
    );
    const explicitCaseRungs = buildDiscoveryLadderRungs({
      queryType: "symbol",
      pattern: "SpawnBlocking",
      explicitCaseSensitive: true,
    });
    assert.equal(explicitCaseRungs.length, 0);
  });

  it("emits [facets], [areas], [next] and demotes docs/ and tests/ on broad text and symbol queries (rg & Node parity)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-facets-"));
    try {
      await fs.mkdir(path.join(dir, "docs", "specs"), { recursive: true });
      await fs.mkdir(path.join(dir, "tests"), { recursive: true });
      await fs.mkdir(path.join(dir, "packages", "math-core", "src"), { recursive: true });
      await fs.mkdir(path.join(dir, "packages", "app", "src"), { recursive: true });

      await fs.writeFile(
        path.join(dir, "docs", "specs", "a_design.md"),
        Array.from({ length: 6 }, (_, i) => `Design note ${i}: checkAnswer validates input`).join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "tests", "a_check.test.ts"),
        [
          'import { checkAnswer } from "../packages/math-core/src/check.js";',
          ...Array.from({ length: 5 }, (_, i) => `expect(checkAnswer(${i})).toBe(true);`),
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages", "math-core", "src", "check.ts"),
        [
          "export function checkAnswer(val: number): boolean {",
          "  // checkAnswer core",
          "  return val > 0;",
          "}",
          "export type CheckFn = typeof checkAnswer;",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages", "app", "src", "runner.ts"),
        [
          'import { checkAnswer } from "@uchitopia/math-core";',
          "export function run(x: number) {",
          "  const a = checkAnswer(x);",
          "  const b = checkAnswer(x + 1);",
          "  return a && b;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: dir,
            queries: [
              { type: "text", pattern: "checkAnswer" },
              { type: "symbol", pattern: "checkAnswer" },
              { type: "text", pattern: "checkAnswer", fileType: "md" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const secs = res.text.split("\n\n");

        const s0 = secs[0]!;
        assert.match(s0, /\.\.\. \[facets: \d+ hits · 4 files · .*def \d+.*call \d+.*import \d+.*demoted: \d+ test, \d+ docs\]/);
        assert.match(s0, /\.\.\. \[areas: /);
        assert.match(s0, /\.\.\. \[next: path:"packages\//);
        const idxCore = s0.indexOf("packages/math-core/src/check.ts");
        const idxApp = s0.indexOf("packages/app/src/runner.ts");
        const idxTest = s0.indexOf("tests/a_check.test.ts");
        const idxDoc = s0.indexOf("docs/specs/a_design.md");
        assert.ok(idxCore > 0 && idxApp > 0 && idxTest > 0 && idxDoc > 0, s0);
        assert.ok(idxCore < idxTest && idxApp < idxTest && idxTest < idxDoc, `Expected source < test < docs:\n${s0}`);

        const s1 = secs[1]!;
        assert.match(s1, /\.\.\. \[facets: \d+ hits · 4 files · .*demoted: \d+ test, \d+ docs\]/);
        assert.match(s1, /\.\.\. \[areas: /);
        const defIdx = s1.indexOf("[definitions]");
        const tstIdx = s1.indexOf("[tests/comments]");
        assert.ok(defIdx !== -1 && tstIdx > defIdx, s1);
        assert.ok(s1.indexOf("docs/specs/a_design.md", tstIdx) > tstIdx, s1);

        const s2 = secs[2]!;
        assert.match(s2, /docs\/specs\/a_design\.md/);
        assert.doesNotMatch(s2, /\[facets:/);
        assert.doesNotMatch(s2, /demoted:/);

        const tight = await runBatchSearch(
          {
            cwd: dir,
            maxChars: 520,
            queries: [{ type: "text", pattern: "checkAnswer" }],
          },
          { forceNodeFallback },
        );
        assert.equal(tight.isError, false);
        assert.ok(tight.text.length <= 520, `Got ${tight.text.length} chars:\n${tight.text}`);
        assert.match(tight.text, /packages\/math-core\/src\/check\.ts/);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("climbs the discovery ladder on 0 exact hits (case-insensitive, identifier-split, substring, token-relax) and respects explicit caseSensitive: true", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ladder-"));
    try {
      await fs.writeFile(
        path.join(dir, "engine.ts"),
        [
          "export function spawn_blocking(task: string) { return task; }",
          "export function isIdentifierNode(n: string) { return n.length > 0; }",
          "export function retryWithExponentialBackoff() { return 42; }",
        ].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: dir,
            queries: [
              { type: "symbol", pattern: "spawn_Blocking" },
              { type: "symbol", pattern: "SpawnBlocking" },
              { type: "symbol", pattern: "isIdentifier" },
              { type: "text", pattern: "retry backoff" },
              { type: "symbol", pattern: "SpawnBlocking", caseSensitive: true },
              { type: "text", pattern: "COMPLETELY_ABSENT_XYZ_999" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const secs = res.text.split("\n\n");

        assert.match(secs[0]!, /\.\.\. \[discovery: 0 exact hits -> matched via case-insensitive/);
        assert.match(secs[0]!, /spawn_blocking/);

        assert.match(secs[1]!, /\.\.\. \[discovery: 0 exact hits -> matched via identifier-split/);
        assert.match(secs[1]!, /\[definitions\]/);
        assert.match(secs[1]!, /spawn_blocking/);

        assert.match(secs[2]!, /\.\.\. \[discovery: 0 exact hits -> matched via substring-relax/);
        assert.match(secs[2]!, /\[definitions\]/);
        assert.match(secs[2]!, /isIdentifierNode/);

        assert.match(secs[3]!, /\.\.\. \[discovery: 0 exact hits -> matched via token-relax/);
        assert.match(secs[3]!, /retryWithExponentialBackoff/);

        assert.match(secs[4]!, /\(no matches\)/);
        assert.doesNotMatch(secs[4]!, /\[discovery:/);

        assert.match(secs[5]!, /\(no matches\)/);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
