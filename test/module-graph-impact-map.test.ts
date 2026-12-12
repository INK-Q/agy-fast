import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { parseUnifiedDiffZeroContext } from "../src/utils/impact-and-map.js";
import { clearWorkspaceCaches } from "../src/utils/workspace-cache.js";

async function createMonorepoFixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-graph-"));
  await fs.mkdir(path.join(root, "packages", "math-core", "src", "gen"), { recursive: true });
  await fs.mkdir(path.join(root, "packages", "math-core", "tests"), { recursive: true });
  await fs.mkdir(path.join(root, "packages", "math-ui", "src"), { recursive: true });
  await fs.mkdir(path.join(root, "packages", "workshop-core", "src"), { recursive: true });
  await fs.mkdir(path.join(root, "apps", "web", "src", "utils"), { recursive: true });

  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "demo-mono",
      private: true,
      type: "module",
      workspaces: ["packages/*"],
    }),
    "utf8",
  );

  await fs.writeFile(
    path.join(root, "tsconfig.json"),
    [
      "{",
      "  // JSONC comment should parse cleanly",
      '  "compilerOptions": {',
      '    "baseUrl": ".",',
      '    "paths": {',
      '      "@web/*": ["apps/web/src/*"],',
      "    },",
      "  },",
      "}",
    ].join("\n"),
    "utf8",
  );

  // Package 1: @uchitopia/math-core with root + subpath + wildcard exports
  await fs.writeFile(
    path.join(root, "packages", "math-core", "package.json"),
    JSON.stringify({
      name: "@uchitopia/math-core",
      type: "module",
      exports: {
        ".": "./src/index.ts",
        "./gen/*": "./src/gen/*.ts",
      },
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-core", "src", "rng.ts"),
    [
      "export interface Rng {",
      "  next(): number;",
      "}",
      "export function makeRng(seed: number): Rng {",
      "  let s = seed;",
      "  return { next: () => (s = (s * 1664525 + 1013904223) >>> 0) };",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-core", "src", "other.ts"),
    "export function formatLabel(v: number): string { return String(v); }\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-core", "src", "index.ts"),
    [
      'export { makeRng, type Rng } from "./rng.ts";',
      'export { formatLabel } from "./other.ts";',
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-core", "src", "gen", "g1-4.ts"),
    [
      'import { makeRng } from "../rng.ts";',
      "export function genTask(seed: number) {",
      "  return makeRng(seed).next();",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-core", "tests", "rng.test.ts"),
    [
      'import { makeRng } from "../src/rng.ts";',
      "export function testRng() { return makeRng(42).next(); }",
    ].join("\n") + "\n",
    "utf8",
  );

  // Package 2: @uchitopia/math-ui consuming @uchitopia/math-core + wildcard subpath
  await fs.writeFile(
    path.join(root, "packages", "math-ui", "package.json"),
    JSON.stringify({ name: "@uchitopia/math-ui", type: "module", main: "./src/widget.ts" }),
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-ui", "src", "widget.ts"),
    [
      'import { makeRng } from "@uchitopia/math-core";',
      'import { genTask } from "@uchitopia/math-core/gen/g1-4";',
      "export function renderWidget(seed: number) {",
      "  return makeRng(seed).next() + genTask(seed);",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-ui", "src", "aliased.ts"),
    [
      'import { makeRng as createSeededRng } from "@uchitopia/math-core";',
      "export function runAliased() {",
      "  return createSeededRng(7).next();",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-ui", "src", "only-label.ts"),
    [
      'import { formatLabel } from "@uchitopia/math-core";',
      "export function renderBadge(n: number) {",
      "  return formatLabel(n);",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "math-ui", "src", "widget.test.ts"),
    [
      'import { makeRng } from "@uchitopia/math-core";',
      "export function testWidget() { return makeRng(1).next(); }",
    ].join("\n") + "\n",
    "utf8",
  );

  // Package 3: @uchitopia/workshop-core with HOMONYM makeRng (must NEVER pollute math-core!)
  await fs.writeFile(
    path.join(root, "packages", "workshop-core", "package.json"),
    JSON.stringify({
      name: "@uchitopia/workshop-core",
      type: "module",
      exports: { ".": "./src/index.ts" },
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "workshop-core", "src", "index.ts"),
    "export function makeRng(seed: number) { return seed + 1; }\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "packages", "workshop-core", "src", "flow.ts"),
    [
      'import { makeRng } from "@uchitopia/workshop-core";',
      "export function runFlow() { return makeRng(99); }",
    ].join("\n") + "\n",
    "utf8",
  );

  // tsconfig paths @web/* consumer
  await fs.writeFile(
    path.join(root, "apps", "web", "src", "utils", "fmt.ts"),
    "export function fmt(x: number) { return `#${x}`; }\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "apps", "web", "src", "page.ts"),
    [
      'import { fmt } from "@web/utils/fmt";',
      'import { makeRng } from "@uchitopia/math-core";',
      "export function showPage() { return fmt(makeRng(3).next()); }",
    ].join("\n") + "\n",
    "utf8",
  );

  return root;
}

describe("Phase 2: workspace/tsconfig/barrel routing, impact analysis, and PageRank map", () => {
  it("resolves workspace packages, wildcard exports, tsconfig paths, barrels, and package-local tests in type: 'related'", async () => {
    clearWorkspaceCaches();
    const root = await createMonorepoFixture();
    try {
      const res = await runBatchSearch({
        cwd: root,
        queries: [
          { type: "related", pattern: "packages/math-core/src/rng.ts" },
          { type: "related", pattern: "packages/math-ui/src/widget.ts" },
          { type: "related", pattern: "apps/web/src/utils/fmt.ts" },
        ],
      });
      assert.equal(res.isError, false);
      assert.ok(Buffer.byteLength(res.text, "utf8") <= 8_800);
      const [sRng, sWidget, sFmt] = res.text.split("\n\n");

      // 1. rng.ts: direct + barrel-routed cross-package importers + package-local test, ZERO workshop-core homonym noise
      assert.match(sRng!, /Imported by:/);
      assert.match(sRng!, /packages\/math-core\/src\/index\.ts/);
      assert.match(sRng!, /packages\/math-core\/src\/gen\/g1-4\.ts/);
      assert.match(
        sRng!,
        /packages\/math-ui\/src\/widget\.ts \(via packages\/math-core\/src\/index\.ts\)/,
      );
      assert.match(sRng!, /Tests:\n  packages\/math-core\/tests\/rng\.test\.ts/);
      assert.doesNotMatch(sRng!, /workshop-core/);

      // 2. widget.ts: resolves @uchitopia/math-core and wildcard @uchitopia/math-core/gen/g1-4
      assert.match(sWidget!, /Imports:/);
      assert.match(sWidget!, /packages\/math-core\/src\/index\.ts/);
      assert.match(sWidget!, /packages\/math-core\/src\/gen\/g1-4\.ts/);

      // 3. tsconfig paths @web/utils/fmt reverse lookup finds apps/web/src/page.ts
      assert.match(sFmt!, /Imported by:\n  apps\/web\/src\/page\.ts/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("computes surgical symbol-scoped impact with alias detection, barrel filtering, and git diff HEAD mode", async () => {
    clearWorkspaceCaches();
    const root = await createMonorepoFixture();
    try {
      // Init git repo and commit baseline
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: root });

      // 1. Explicit file::symbol impact
      const symImpact = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "packages/math-core/src/rng.ts::makeRng" }],
      });
      assert.equal(symImpact.isError, false);
      assert.ok(Buffer.byteLength(symImpact.text, "utf8") <= 8_800);
      assert.match(symImpact.text, /Affected production/);
      assert.match(symImpact.text, /packages\/math-core\/src\/gen\/g1-4\.ts/);
      assert.match(symImpact.text, /packages\/math-ui\/src\/widget\.ts/);
      // Aliased import `import { makeRng as createSeededRng }` is caught!
      assert.match(symImpact.text, /packages\/math-ui\/src\/aliased\.ts/);
      // Unrelated consumer of the same barrel (`only-label.ts` imports formatLabel only) is filtered out!
      assert.doesNotMatch(symImpact.text, /only-label\.ts/);
      // Cross-package homonym (`workshop-core/src/flow.ts`) is completely excluded!
      assert.doesNotMatch(symImpact.text, /workshop-core/);
      // Tests are cleanly split into Tests to run
      const testsSec = symImpact.text.slice(symImpact.text.indexOf("Tests to run"));
      assert.match(testsSec, /packages\/math-core\/tests\/rng\.test\.ts/);
      assert.match(testsSec, /packages\/math-ui\/src\/widget\.test\.ts/);

      // 2. Edit makeRng body and run type: "impact", pattern: "HEAD"
      await fs.writeFile(
        path.join(root, "packages", "math-core", "src", "rng.ts"),
        [
          "export interface Rng {",
          "  next(): number;",
          "}",
          "export function makeRng(seed: number): Rng {",
          "  let s = seed ^ 0x9e3779b9;",
          "  return { next: () => (s = (s * 1664525 + 1013904223) >>> 0) };",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      const diffImpact = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "HEAD" }],
      });
      assert.equal(diffImpact.isError, false);
      assert.match(diffImpact.text, /packages\/math-core\/src\/rng\.ts :: makeRng/);
      assert.match(diffImpact.text, /packages\/math-ui\/src\/widget\.ts/);
      assert.doesNotMatch(diffImpact.text, /only-label\.ts/);
      assert.doesNotMatch(diffImpact.text, /workshop-core/);

      // 3. Tight maxChars budget holds cleanly
      const tight = await runBatchSearch({
        cwd: root,
        maxChars: 500,
        queries: [{ type: "impact", pattern: "packages/math-core/src/rng.ts::makeRng" }],
      });
      assert.equal(tight.isError, false);
      assert.ok(tight.text.length <= 500, `Expected <=500 chars, got ${tight.text.length}`);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("ranks hubs via 20-iter PageRank, supports personalized focus, and formats skeleton signatures in type: 'map'", async () => {
    clearWorkspaceCaches();
    const root = await createMonorepoFixture();
    try {
      const globalMap = await runBatchSearch({
        cwd: root,
        queries: [
          { type: "map", pattern: "*", maxResults: 10 },
          { type: "map", pattern: "widget", outputMode: "count", maxResults: 5 },
        ],
      });
      assert.equal(globalMap.isError, false);
      assert.ok(Buffer.byteLength(globalMap.text, "utf8") <= 8_800);
      const [sGlobal, sFocused] = globalMap.text.split("\n\n");

      // Global map ranks central hub (rng.ts / index.ts) with in-degree and compact signatures, excluding tests
      assert.match(sGlobal!, /\.\.\. \[map: \d+ files · \d+ import edges/);
      assert.match(sGlobal!, /packages\/math-core\/src\/index\.ts \[in:\d+/);
      assert.match(sGlobal!, /packages\/math-core\/src\/rng\.ts \[in:\d+/);
      assert.match(sGlobal!, /export function makeRng/);
      assert.doesNotMatch(sGlobal!, /rng\.test\.ts/);

      // Focused map prioritizes widget.ts at the top in count mode
      assert.match(sFocused!, /personalized \(1 seed for "widget"\)/);
      const firstFileLine = sFocused!
        .split("\n")
        .find((l) => l.startsWith("packages/") || l.startsWith("apps/"));
      assert.match(firstFileLine ?? "", /^packages\/math-ui\/src\/widget\.ts: in=\d+ out=\d+ pr=/);

      // Pure unit check for parseUnifiedDiffZeroContext
      const parsedHunks = parseUnifiedDiffZeroContext(
        "+++ b/src/foo.ts\n@@ -10,0 +11,3 @@\n@@ -25,2 +28,0 @@\n",
      );
      assert.deepEqual(parsedHunks, [
        {
          relFile: "src/foo.ts",
          ranges: [
            [11, 13],
            [28, 28],
          ],
        },
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
