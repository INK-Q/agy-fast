import { promises as fs } from "node:fs";
import path from "node:path";
import {
  extractSymbolsFromLines,
  type SymbolEntry,
} from "../tools/outliners/index.js";
import { execBinaryAsync, withNonInteractiveGitEnv } from "./exec-utils.js";
import {
  decodeTextBuffer,
  isLikelyBinary,
  resolvePath,
  toPosixPath,
  type WalkDirEntry,
} from "./fs-utils.js";
import {
  GRAPH_CODE_EXTS,
  computeImportPageRank,
  extractLocalAliasesForSymbols,
  getOrBuildWorkspaceImportGraph,
  getWarmWorkspaceImportGraph,
  getWorkspaceModuleResolver,
  isInsideDir,
  type WorkspaceModuleResolver,
} from "./module-graph.js";
import { sliceSafeChars } from "./output-filter.js";
import { formatDidYouMeanSuffix } from "./path-suggest.js";
import {
  buildSymbolRegexPattern,
  findGitCoChanges,
  findInnermostSymbol,
  findMatchingTests,
  findReverseImporterDetails,
  isCommentLine,
  isTestFilePath,
  type RenderedSmartSection,
  type SmartFileMatches,
} from "./smart-search.js";
import { splitSymbolShorthandSpec } from "./symbol-shorthand.js";
import { getCachedOutline, setCachedOutline } from "./workspace-cache.js";

type ImpactHitRole = "import" | "call" | "type" | "ident" | "comment";

const DOCS_PATH_RE =
  /(?:^|\/)(?:docs?|documentation)\/|\.(?:md|mdx|markdown|rst|txt)$|(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.[^/]+)?$/i;
const isDocsFilePath = (rel: string): boolean => DOCS_PATH_RE.test(rel);

const IMPACT_IMPORT_RE =
  /^(?:import\b|export\s+(?:type\s+)?\{|export\s+\*|from\s+\S+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+|(?:module\.)?exports\b|#include\b)|\brequire\s*\(/;

function createImpactRoleClassifier(unionPattern: string): (relPath: string, lineText: string) => ImpactHitRole {
  const callRe = new RegExp(`(?:^|[^A-Za-z0-9_$])${unionPattern}\\s*(?:<[^>()]{1,60}>)?\\s*\\(`);
  const typeRe = new RegExp(
    `(?:[:<]\\s*(?:readonly\\s+)?${unionPattern}(?![A-Za-z0-9_$])|\\b(?:extends|implements|as|impl|instanceof)\\s+${unionPattern}(?![A-Za-z0-9_$])|->\\s*${unionPattern}(?![A-Za-z0-9_$]))`,
  );
  return (rel, line) => {
    const t = line.trim();
    if (!t || isCommentLine(t, rel) || isDocsFilePath(rel)) return "comment";
    if (IMPACT_IMPORT_RE.test(t)) return "import";
    if (callRe.test(t)) return "call";
    if (typeRe.test(t)) return "type";
    return "ident";
  };
}

const bLen = (s: string): number => Buffer.byteLength(s, "utf8");
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_FILES = 12;
const MAX_CONE_READ_FILES = 600;

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^:-]+$/;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const count = Math.min(Math.max(1, Math.trunc(concurrency)), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx]!);
      }
    }),
  );
}

async function readLinesAndSymbols(
  absPath: string,
): Promise<{ lines: string[]; symbols: SymbolEntry[] } | null> {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
    const buf = await fs.readFile(absPath);
    if (isLikelyBinary(buf)) return null;
    const decoded = decodeTextBuffer(buf);
    const lines = decoded.content.replace(/\r\n/g, "\n").split("\n");
    const cached = getCachedOutline(absPath, st);
    if (cached) {
      return { lines, symbols: cached.symbols };
    }
    const symbols = extractSymbolsFromLines(absPath, lines);
    setCachedOutline(absPath, st, {
      lineCount: lines.length,
      encoding: decoded.encoding,
      symbols,
    });
    return { lines, symbols };
  } catch {
    return null;
  }
}

export interface ParsedDiffFileHunks {
  relFile: string;
  ranges: Array<[number, number]>;
}

/**
 * Parses `git diff -U0 --no-renames` stdout into per-file changed line ranges.
 */
export function parseUnifiedDiffZeroContext(diffOutput: string): ParsedDiffFileHunks[] {
  const byFile = new Map<string, Array<[number, number]>>();
  let currentFile: string | null = null;

  for (const rawLine of diffOutput.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
        continue;
      }
      const clean = target.startsWith("b/") ? target.slice(2) : target;
      currentFile = clean.replace(/\\/g, "/");
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
      continue;
    }
    if (rawLine.startsWith("@@ ") && currentFile) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (!m) continue;
      const start = Math.max(1, Number.parseInt(m[1]!, 10));
      const count = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
      const end = count === 0 ? start : start + count - 1;
      byFile.get(currentFile)!.push([start, end]);
    }
  }

  return [...byFile.entries()].map(([relFile, ranges]) => ({ relFile, ranges }));
}

function isExplicitDiffKeyword(raw: string): boolean {
  return (
    raw === "HEAD" ||
    raw === "staged" ||
    raw === "--staged" ||
    raw === "--cached" ||
    raw === "working" ||
    /^HEAD[~^]\d*$/.test(raw) ||
    raw.includes("..")
  );
}

function buildGitDiffArgs(raw: string): string[] | null {
  if (raw === "HEAD") return ["diff", "--no-ext-diff", "--no-textconv", "-U0", "--no-renames", "HEAD"];
  if (raw === "staged" || raw === "--staged" || raw === "--cached") {
    return ["diff", "--no-ext-diff", "--no-textconv", "-U0", "--no-renames", "--cached"];
  }
  if (raw === "working") return ["diff", "--no-ext-diff", "--no-textconv", "-U0", "--no-renames"];
  if (raw.startsWith("-") || !SAFE_GIT_REF_RE.test(raw)) return null;
  return ["diff", "--no-ext-diff", "--no-textconv", "-U0", "--no-renames", raw];
}

interface ImpactTarget {
  relFile: string;
  absFile: string;
  symbols: string[];
}

interface ConeHitSummary {
  file: string;
  viaBarrel?: string;
  isDirectTest?: boolean;
  hitCount: number;
  callCount: number;
  sampleHits: string[];
  inDegree: number;
}

async function scanConeFileForSymbols(
  absPath: string,
  relPath: string,
  symbols: readonly string[],
): Promise<{ hitCount: number; callCount: number; sampleHits: string[] } | null> {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
    const buf = await fs.readFile(absPath);
    if (isLikelyBinary(buf)) return null;
    const text = decodeTextBuffer(buf).content;
    const { aliases, namespaces } = extractLocalAliasesForSymbols(text, symbols);
    const allNames = [...new Set([...symbols, ...aliases])];
    if (allNames.length === 0) return { hitCount: 0, callCount: 0, sampleHits: [] };

    const unionPattern = `(?:${allNames.map(buildSymbolRegexPattern).join("|")})`;
    const matchRe = new RegExp(unionPattern);
    const nsRe =
      namespaces.length > 0
        ? new RegExp(
            `\\b(?:${namespaces.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.(?:${symbols.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
          )
        : null;
    const classifyRole = createImpactRoleClassifier(unionPattern);

    const lines = text.replace(/\r\n/g, "\n").split("\n");
    let hitCount = 0;
    let callCount = 0;
    const sampleHits: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!matchRe.test(line) && !(nsRe && nsRe.test(line))) continue;
      const role: ImpactHitRole = classifyRole(relPath, line);
      if (role === "comment") continue;
      hitCount += 1;
      if (role === "call" || role === "type" || role === "ident") {
        callCount += 1;
      }
      if (sampleHits.length < 3) {
        sampleHits.push(`L${i + 1} ${role}`);
      }
    }
    return { hitCount, callCount, sampleHits };
  } catch {
    return null;
  }
}

function renderBudgetedMultiSection(
  header: string,
  metaLines: string[],
  sections: Array<{ label: string; items: string[]; emptyText?: string }>,
): RenderedSmartSection {
  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const fmt = (cnts: number[], includeMeta: boolean): string => {
      const out = [header];
      if (includeMeta) {
        for (const m of metaLines) out.push(m);
      }
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i]!;
        if (s.items.length === 0) {
          if (s.emptyText !== undefined) {
            out.push(`${s.label} ${s.emptyText}`);
          }
          continue;
        }
        out.push(`${s.label} (${s.items.length}):`);
        const shown = cnts[i]!;
        for (let j = 0; j < shown; j++) {
          out.push(`  ${s.items[j]!}`);
        }
        if (s.items.length > shown) {
          out.push(`  ... (+${s.items.length - shown} more)`);
        }
      }
      return out.join("\n");
    };

    const fullCounts = sections.map((s) => s.items.length);
    const full = fmt(fullCounts, true);
    if (!bounded || (full.length <= cb && bLen(full) <= bb)) return full;

    const tryFit = (includeMeta: boolean): string | null => {
      const cnts = sections.map(() => 0);
      let best = fmt(cnts, includeMeta);
      if (best.length > cb || bLen(best) > bb) return null;
      for (let moved = true; moved; ) {
        moved = false;
        for (let i = 0; i < sections.length; i++) {
          if (cnts[i]! >= sections[i]!.items.length) continue;
          cnts[i]! += 1;
          const cand = fmt(cnts, includeMeta);
          if (cand.length <= cb && bLen(cand) <= bb) {
            best = cand;
            moved = true;
          } else {
            cnts[i]! -= 1;
          }
        }
      }
      return best;
    };

    return tryFit(true) ?? tryFit(false);
  };

  return { text: render(Infinity, Infinity)!, customFit: render };
}

export async function runImpactQuery(params: {
  header: string;
  pattern: string;
  baseCwd: string;
  searchRoot: string;
  remainingMs: number;
  maxResults: number;
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
  searchRegex?: (pattern: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
}): Promise<RenderedSmartSection> {
  const { header, pattern, baseCwd, searchRoot, remainingMs, maxResults, searchText, searchRegex } = params;
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error(
      "Impact query 'pattern' must be a git ref ('HEAD', 'staged', 'main...HEAD'), a file path, or 'file::symbol'",
    );
  }

  let cwd = baseCwd;
  const targets: ImpactTarget[] = [];
  let modeLabel = "file";
  let diffTotalChanged = 0;
  let diffSkippedTests = 0;

  const tryResolveFileTarget = async (
    rawPath: string,
  ): Promise<{ absFile: string; relFile: string } | null> => {
    let abs = resolvePath(rawPath, cwd);
    if (!isInsideDir(cwd, abs)) {
      const [rc, rt] = await Promise.all([
        fs.realpath(cwd),
        fs.realpath(abs),
      ]).catch(() => ["", ""]);
      if (!rc || !rt || !isInsideDir(rc, rt)) return null;
      cwd = rc;
      abs = rt;
    }
    const st = await fs.stat(abs).catch(() => null);
    if (!st || !st.isFile()) return null;
    return { absFile: abs, relFile: toPosixPath(path.relative(cwd, abs)) };
  };

  const splitSpec = splitSymbolShorthandSpec(trimmed);
  const explicitDiff = isExplicitDiffKeyword(trimmed);

  if (!explicitDiff && splitSpec) {
    const resolved = await tryResolveFileTarget(splitSpec.filePath);
    if (resolved) {
      const symbols = splitSpec.namesPart
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => (s.includes(".") ? s.split(".").pop()! : s));
      if (symbols.length === 0) {
        throw new Error(`Impact query '${trimmed}' has an empty symbol list after '::'`);
      }
      modeLabel = "symbol";
      targets.push({ ...resolved, symbols });
    }
  }

  if (targets.length === 0 && !explicitDiff) {
    const resolved = await tryResolveFileTarget(trimmed);
    if (resolved) {
      modeLabel = "file";
      targets.push({ ...resolved, symbols: [] });
    }
  }

  if (targets.length === 0) {
    const gitArgs = buildGitDiffArgs(trimmed);
    if (!gitArgs) {
      const absGuess = resolvePath(splitSpec ? splitSpec.filePath : trimmed, cwd);
      const hint = await formatDidYouMeanSuffix(absGuess, cwd);
      throw new Error(`Target file or git ref does not exist: ${trimmed}${hint}`);
    }
    const res = await execBinaryAsync(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        "-c",
        "gpg.program=false",
        "--no-pager",
        ...gitArgs,
      ],
      {
        cwd,
        timeoutMs: Math.min(3_000, Math.max(400, remainingMs)),
        maxOutputBytes: 1024 * 1024,
        env: withNonInteractiveGitEnv(),
      },
    );
    if (res.error || res.timedOut || res.exitCode !== 0) {
      const absGuess = resolvePath(splitSpec ? splitSpec.filePath : trimmed, cwd);
      const hint = await formatDidYouMeanSuffix(absGuess, cwd);
      const detail = res.stderr?.trim() || res.error || "git diff failed";
      throw new Error(`Impact target '${trimmed}' not found as file or git diff (${detail})${hint}`);
    }

    modeLabel = `diff:${trimmed}`;
    const diffEntries = parseUnifiedDiffZeroContext(res.stdout);
    diffTotalChanged = diffEntries.length;
    if (diffEntries.length === 0) {
      return {
        text: `${header}\n... [impact (${modeLabel}): 0 changed files — working tree is clean relative to ${trimmed}]`,
      };
    }

    const codeEntries: ParsedDiffFileHunks[] = [];
    const otherSourceEntries: ParsedDiffFileHunks[] = [];
    for (const entry of diffEntries) {
      if (isTestFilePath(entry.relFile) || isDocsFilePath(entry.relFile)) {
        diffSkippedTests += 1;
        continue;
      }
      const ext = path.posix.extname(entry.relFile).toLowerCase();
      if (GRAPH_CODE_EXTS.has(ext)) {
        codeEntries.push(entry);
      } else {
        otherSourceEntries.push(entry);
      }
    }

    const prioritizedDiff = [...codeEntries, ...otherSourceEntries];
    const inspectEntries = (
      prioritizedDiff.length > 0 ? prioritizedDiff : diffEntries
    ).slice(0, MAX_DIFF_FILES);

    await runWithConcurrency(inspectEntries, 6, async (entry) => {
      const absFile = path.resolve(cwd, entry.relFile);
      if (!isInsideDir(cwd, absFile)) return;
      const st = await fs.stat(absFile).catch(() => null);
      if (!st || !st.isFile()) return;
      const parsed = await readLinesAndSymbols(absFile);
      const symNames = new Set<string>();
      if (parsed) {
        for (const [lo, hi] of entry.ranges) {
          for (let ln = lo; ln <= Math.min(hi, lo + 80); ln++) {
            const sym = findInnermostSymbol(parsed.symbols, ln);
            if (sym && sym.name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sym.name)) {
              symNames.add(sym.name);
            }
          }
        }
      }
      targets.push({
        relFile: entry.relFile,
        absFile,
        symbols: [...symNames],
      });
    });

    if (targets.length === 0) {
      return {
        text: `${header}\n... [impact (${modeLabel}): ${diffTotalChanged} changed files, none readable on disk]`,
      };
    }
  }

  const resolver: WorkspaceModuleResolver = await getWorkspaceModuleResolver(cwd);
  const warmGraph = getWarmWorkspaceImportGraph(cwd, searchRoot);
  const targetFileSet = new Set(targets.map((t) => t.relFile));

  const prodMap = new Map<string, ConeHitSummary>();
  const testMap = new Map<string, ConeHitSummary>();
  const allBarrels = new Set<string>();
  let docsCount = 0;
  let filteredUnrelatedBarrel = 0;

  await runWithConcurrency(targets, 4, async (target) => {
    const [impDetails, matchingTests] = await Promise.all([
      findReverseImporterDetails({
        targetAbs: target.absFile,
        relTarget: target.relFile,
        cwd,
        searchRoot,
        resolver,
        symbolNames: target.symbols.length > 0 ? target.symbols : undefined,
        maxBarrelHops: 2,
        searchText,
        searchRegex,
      }),
      findMatchingTests(target.relFile, cwd),
    ]);

    for (const b of impDetails.barrels) allBarrels.add(b);

    const coneEntries = new Map<string, { viaBarrel?: string; isDirectTest?: boolean }>();
    for (const e of impDetails.all) {
      if (targetFileSet.has(e.file)) continue;
      if (!coneEntries.has(e.file)) {
        coneEntries.set(e.file, { ...(e.viaBarrel ? { viaBarrel: e.viaBarrel } : {}) });
      }
    }
    for (const tf of matchingTests) {
      if (targetFileSet.has(tf)) continue;
      const prev = coneEntries.get(tf);
      if (prev) {
        prev.isDirectTest = true;
      } else {
        coneEntries.set(tf, { isDirectTest: true });
      }
    }

    // Prioritize matching tests -> direct importers -> barrel-routed consumers
    const coneList = [...coneEntries.entries()]
      .sort(([, a], [, b]) => {
        const rankA = a.isDirectTest ? 0 : !a.viaBarrel ? 1 : 2;
        const rankB = b.isDirectTest ? 0 : !b.viaBarrel ? 1 : 2;
        return rankA - rankB;
      })
      .slice(0, MAX_CONE_READ_FILES);

    const recordHit = (
      relFile: string,
      info: { viaBarrel?: string; isDirectTest?: boolean },
      scan: { hitCount: number; callCount: number; sampleHits: string[] } | null,
    ) => {
      if (isDocsFilePath(relFile)) {
        docsCount += 1;
        return;
      }
      const isTest = isTestFilePath(relFile) || Boolean(info.isDirectTest);
      const bucket = isTest ? testMap : prodMap;
      const inDegree = warmGraph?.inEdges.get(relFile)?.length ?? 0;
      const existing = bucket.get(relFile);
      if (!existing) {
        bucket.set(relFile, {
          file: relFile,
          viaBarrel: info.viaBarrel,
          isDirectTest: info.isDirectTest,
          hitCount: scan?.hitCount ?? 0,
          callCount: scan?.callCount ?? 0,
          sampleHits: scan?.sampleHits ?? [],
          inDegree,
        });
      } else {
        existing.hitCount += scan?.hitCount ?? 0;
        existing.callCount += scan?.callCount ?? 0;
        if (!existing.viaBarrel && info.viaBarrel) existing.viaBarrel = info.viaBarrel;
        if (info.isDirectTest) existing.isDirectTest = true;
        for (const h of scan?.sampleHits ?? []) {
          if (existing.sampleHits.length < 3 && !existing.sampleHits.includes(h)) {
            existing.sampleHits.push(h);
          }
        }
      }
    };

    if (target.symbols.length > 0) {
      await runWithConcurrency(coneList, 24, async ([relFile, info]) => {
        if (isDocsFilePath(relFile)) {
          docsCount += 1;
          return;
        }
        const scan = await scanConeFileForSymbols(
          path.resolve(cwd, relFile),
          relFile,
          target.symbols,
        );
        const isBarrelItself = allBarrels.has(relFile);
        // Precision filter: exclude barrel/importer cone files that never reference the target symbol(s)
        // (unless it is a direct matching test file or the re-exporting barrel itself).
        if ((!scan || scan.hitCount === 0) && !info.isDirectTest && !isBarrelItself) {
          filteredUnrelatedBarrel += 1;
          return;
        }
        recordHit(relFile, info, scan);
      });
    } else {
      for (const [relFile, info] of coneList) {
        recordHit(relFile, info, null);
      }
    }
  });

  // Co-change for primary target file(s)
  const coChangeLists = await Promise.all(
    targets.slice(0, 2).map((t) =>
      findGitCoChanges(t.relFile, cwd, Math.min(1_200, Math.max(250, remainingMs))),
    ),
  );
  const coChanges = [...new Set(coChangeLists.flat())].slice(0, 5);

  const sortCone = (a: ConeHitSummary, b: ConeHitSummary) =>
    (b.callCount > 0 ? 1 : 0) - (a.callCount > 0 ? 1 : 0) ||
    b.inDegree - a.inDegree ||
    b.hitCount - a.hitCount ||
    (a.viaBarrel ? 1 : 0) - (b.viaBarrel ? 1 : 0) ||
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);

  const formatEntry = (e: ConeHitSummary): string => {
    const tags: string[] = [];
    if (e.viaBarrel) tags.push(`via ${e.viaBarrel}`);
    if (e.sampleHits.length > 0) {
      const more = e.hitCount > e.sampleHits.length ? `, +${e.hitCount - e.sampleHits.length}` : "";
      tags.push(`${e.sampleHits.join(", ")}${more}`);
    } else if (e.isDirectTest) {
      tags.push("matching test");
    }
    if (e.inDegree >= 3) tags.push(`in:${e.inDegree}`);
    return tags.length > 0 ? `${e.file} (${tags.join(" · ")})` : e.file;
  };

  const cap = Math.max(1, Math.min(200, maxResults));
  const prodItems = [...prodMap.values()].sort(sortCone).slice(0, cap).map(formatEntry);
  const testItems = [...testMap.values()].sort(sortCone).slice(0, cap).map(formatEntry);

  const summaryParts = [
    `${prodMap.size} prod affected`,
    `${testMap.size} tests to run`,
  ];
  if (allBarrels.size > 0) summaryParts.push(`${allBarrels.size} barrel${allBarrels.size === 1 ? "" : "s"}`);
  if (filteredUnrelatedBarrel > 0) {
    summaryParts.push(`${filteredUnrelatedBarrel} unrelated cone skipped`);
  }
  if (docsCount > 0) summaryParts.push(`${docsCount} docs`);
  if (diffTotalChanged > targets.length) {
    const extraOmitted = diffTotalChanged - targets.length;
    if (diffSkippedTests > 0 && extraOmitted === diffSkippedTests) {
      summaryParts.push(`${diffSkippedTests} test/doc edits`);
    } else {
      summaryParts.push(`+${extraOmitted} more changed files omitted`);
    }
  }

  const metaLines: string[] = [];
  if (targets.length === 1) {
    const t = targets[0]!;
    metaLines.push(
      `... [target: ${t.relFile}${t.symbols.length > 0 ? ` :: ${t.symbols.join(", ")}` : ""}]`,
    );
  }
  metaLines.push(`... [impact (${modeLabel}): ${summaryParts.join(" · ")}]`);

  const sections: Array<{ label: string; items: string[]; emptyText?: string }> = [];
  if (targets.length > 1) {
    sections.push({
      label: "Changed targets",
      items: targets.map(
        (t) => `${t.relFile}${t.symbols.length > 0 ? ` :: ${t.symbols.join(", ")}` : ""}`,
      ),
    });
  }
  sections.push(
    { label: "Affected production", items: prodItems, emptyText: "(none)" },
    { label: "Tests to run", items: testItems, emptyText: "(none)" },
    { label: "Git co-change", items: coChanges, emptyText: "(none)" },
  );

  return renderBudgetedMultiSection(header, metaLines, sections);
}

// --- Ranked Repository / Subsystem Map (type: "map") ---

function formatCompactSignature(sym: SymbolEntry, lines: string[]): string {
  const rawLine = (lines[sym.startLine - 1] ?? "").trim().replace(/\s+/g, " ");
  if (rawLine && rawLine.length <= 115 && !rawLine.startsWith("{")) {
    const cleaned = rawLine.replace(/\s*\{\s*$/, "");
    return `L${sym.startLine}: ${cleaned}`;
  }
  const range = sym.endLine > sym.startLine ? `L${sym.startLine}-L${sym.endLine}` : `L${sym.startLine}`;
  const sig = rawLine
    ? `${sliceSafeChars(rawLine.replace(/\s*\{\s*$/, ""), 100)}...`
    : `[${sym.kind}] ${sym.name}`;
  return `${range}: ${sig}`;
}

export async function runMapQuery(params: {
  header: string;
  pattern: string;
  baseCwd: string;
  searchRoot: string;
  outputMode?: "content" | "files_with_matches" | "count";
  maxResults?: number;
  allowTests?: boolean;
  allowDocs?: boolean;
  remainingMs: number;
  dirCache?: Map<string, Promise<WalkDirEntry[] | null>>;
}): Promise<RenderedSmartSection> {
  const {
    header,
    pattern,
    baseCwd,
    searchRoot,
    outputMode = "content",
    allowTests = false,
    allowDocs = false,
    remainingMs,
    dirCache,
  } = params;
  const trimmed = pattern.trim();
  const isWildcardFocus =
    !trimmed || trimmed === "*" || trimmed === "**/*" || trimmed === "." || trimmed.toLowerCase() === "all";
  const focusTokens = isWildcardFocus
    ? []
    : trimmed
        .toLowerCase()
        .split(/[\s,/\\]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2);

  const graph = await getOrBuildWorkspaceImportGraph(baseCwd, searchRoot, {
    timeoutMs: Math.min(5_500, Math.max(500, remainingMs)),
    dirCache,
  });

  const eligibleFiles = graph.files.filter((f) => {
    if (!allowDocs && isDocsFilePath(f)) return false;
    if (!allowTests && isTestFilePath(f)) return false;
    return true;
  });

  if (eligibleFiles.length === 0) {
    return { text: `${header}\n(no source files indexed in scope)` };
  }

  const seeds = new Set<string>();
  const tokenHits = new Map<string, number>();
  if (focusTokens.length > 0) {
    for (const f of eligibleFiles) {
      const lower = f.toLowerCase();
      let hits = 0;
      for (const tok of focusTokens) {
        if (lower.includes(tok)) hits += 1;
      }
      if (hits > 0) {
        seeds.add(f);
        tokenHits.set(f, hits);
      }
    }
  }

  const prScores = computeImportPageRank(graph, {
    seeds: seeds.size > 0 ? seeds : undefined,
    iterations: 20,
    damping: 0.85,
    excludeTests: !allowTests,
    isTestFile: isTestFilePath,
  });

  let totalEdges = 0;
  for (const outs of graph.outEdges.values()) totalEdges += outs.length;

  const ranked = eligibleFiles
    .map((file) => {
      const inDeg = graph.inEdges.get(file)?.length ?? 0;
      const outDeg = graph.outEdges.get(file)?.length ?? 0;
      const pr = prScores.get(file) ?? 0;
      const seedScore = tokenHits.get(file) ?? 0;
      return { file, inDeg, outDeg, pr, seedScore, isBarrel: graph.barrels.has(file) };
    })
    .sort(
      (a, b) =>
        b.seedScore - a.seedScore ||
        b.pr - a.pr ||
        b.inDeg - a.inDeg ||
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
    );

  const defaultMax = outputMode === "content" ? 15 : 40;
  const maxTop = outputMode === "content"
    ? Math.max(1, Math.min(40, params.maxResults ?? defaultMax))
    : Math.max(1, Math.min(200, params.maxResults ?? defaultMax));
  const picked = ranked.slice(0, maxTop);

  const focusNote =
    focusTokens.length > 0
      ? seeds.size > 0
        ? ` · personalized (${seeds.size} seed${seeds.size === 1 ? "" : "s"} for "${trimmed}")`
        : ` · no path seeds for "${trimmed}" (global PageRank)`
      : " · global PageRank";
  const statusFlags = [
    ...(graph.truncated ? ["file-cap reached"] : []),
    ...(graph.timedOut ? ["time-capped"] : []),
  ];
  const statusSuffix = statusFlags.length > 0 ? ` · ${statusFlags.join(", ")}` : "";
  const summaryLine = `... [map: ${eligibleFiles.length} files · ${totalEdges} import edges · ${graph.barrels.size} barrels${focusNote}${statusSuffix}]`;

  if (outputMode === "files_with_matches" || outputMode === "count") {
    const lines = picked.map((r) =>
      outputMode === "count"
        ? `${r.file}: in=${r.inDeg} out=${r.outDeg} pr=${r.pr.toFixed(4)}${r.isBarrel ? " [barrel]" : ""}`
        : r.file,
    );
    const omitted = ranked.length - picked.length;
    const footer = omitted > 0 ? `\n... (+${omitted} more files)` : "";
    return { text: `${header}\n${summaryLine}\n${lines.join("\n")}${footer}` };
  }

  // Content mode: extract top-level signatures for top-ranked hub files using outline cache
  const sigByFile = new Map<string, string[]>();
  await runWithConcurrency(picked, 8, async (entry) => {
    const parsed = await readLinesAndSymbols(path.resolve(baseCwd, entry.file));
    if (parsed && parsed.symbols.length > 0) {
      const topLevel = parsed.symbols.filter((s) => s.depth === 0);
      const chosen = (topLevel.length > 0 ? topLevel : parsed.symbols).slice(0, 6);
      const sigs = chosen.map((s) => formatCompactSignature(s, parsed.lines));
      if (topLevel.length > 6) {
        sigs.push(`... (+${topLevel.length - 6} more symbols)`);
      }
      sigByFile.set(entry.file, sigs);
      return;
    }
    if (entry.isBarrel) {
      const outs = graph.outEdges.get(entry.file) ?? [];
      if (outs.length > 0) {
        const fmtReExport = (p: string): string => {
          const base = path.posix.basename(p);
          if (base.toLowerCase().startsWith("index.")) {
            const parent = path.posix.basename(path.posix.dirname(p));
            return parent && parent !== "." ? `${parent}/${base}` : base;
          }
          return base;
        };
        const shown = outs.slice(0, 4).map(fmtReExport);
        const more = outs.length > 4 ? ` +${outs.length - 4} more` : "";
        sigByFile.set(entry.file, [`re-exports: ${shown.join(", ")}${more}`]);
      }
    }
  });

  const blocks = picked.map((entry) => {
    const barrelTag = entry.isBarrel ? " · barrel" : "";
    const fileHeader = `${entry.file} [in:${entry.inDeg} · out:${entry.outDeg}${barrelTag}]`;
    const sigs = sigByFile.get(entry.file) ?? [];
    const full = sigs.length > 0 ? `${fileHeader}\n${sigs.map((s) => `  ${s}`).join("\n")}` : fileHeader;
    const compact = sigs.length > 0 ? `${fileHeader}\n  ${sigs[0]!}` : fileHeader;
    return { full, compact, fileHeader };
  });

  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const hdr = `${header}\n${summaryLine}`;
    if (bounded && (hdr.length + 24 > cb || bLen(hdr) + 24 > bb)) return null;

    const parts = [hdr];
    let usedC = hdr.length;
    let usedB = bLen(hdr);
    let shown = 0;

    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i]!;
      const remAfter = ranked.length - (i + 1);
      const footerReserve = remAfter > 0 ? `\n... (+${remAfter} more ranked files)` : "";
      const resC = bounded ? footerReserve.length : 0;
      const resB = bounded ? bLen(footerReserve) : 0;

      const tryAppend = (chunkText: string): boolean => {
        const chunk = `\n${chunkText}`;
        const cLen = chunk.length;
        const cbLen = bLen(chunk);
        if (!bounded || (usedC + cLen + resC <= cb && usedB + cbLen + resB <= bb)) {
          parts.push(chunk);
          usedC += cLen;
          usedB += cbLen;
          shown += 1;
          return true;
        }
        return false;
      };

      if (tryAppend(blk.full)) continue;
      if (tryAppend(blk.compact)) continue;
      if (tryAppend(blk.fileHeader)) continue;
      break;
    }

    if (shown === 0) return null;
    const omitted = ranked.length - shown;
    if (omitted > 0) {
      const ftr = `\n... (+${omitted} more ranked files)`;
      if (!bounded || (usedC + ftr.length <= cb && usedB + bLen(ftr) <= bb)) {
        parts.push(ftr);
      }
    }
    return parts.join("");
  };

  return { text: render(Infinity, Infinity)!, customFit: render };
}
