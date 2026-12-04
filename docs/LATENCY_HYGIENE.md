# agy-fast Latency, Cache Hygiene & Lazy-Mode Reference

This document preserves the extended Antigravity latency/cache hygiene recommendations and `lazy`-mode quick schemas moved out of always-on `rules/AGENTS.md` to keep every session's standing rule budget lean (~90% smaller).

---

## 1. Latency & Cache Hygiene Guidelines

1. **Smart image hygiene (>150k TTFT)**:
   - Direct image reads are fine in **<150k-token sessions** for **1–2 UI/design-spec screenshots** needing pixel-accurate judgment (consider `/compact` before transitioning into long coding).
   - In **>150k-token sessions** or **bulk screenshot/QA/OCR audits**, loading `.png`/`.jpg`/`.webp` into the main session can invalidate prompt cache and trigger a **3–7x TTFT cliff (40–97s/turn)**—delegate those to a subagent returning **text-only** findings.
2. **Context, cache & SSE hygiene**:
   - Keep subagent reports concise; delegate noisy exploration to read-only subagents.
   - Keep `apply_edits(verify)` / `run_checks` to fast targeted checks (`<=45s`; no >60s servers/watchers; defer >60s suites to phase end); use `outputMode: "full"` only for exit-0 warnings (rerun truncated failures via `run_command` or narrower filter).
   - Avoid mid-session model/effort/Plan-Mode toggling (Desktop v2.35–v2.36 cache reset), and avoid solo `update_steps`/`update_focus` turns.
   - For `<=10s` `run_command`, set `WaitMsBeforeAsync` (5000–10000; 10000 on Windows).
   - Split large writes (~3–5 large files / ~4k–6k output tokens/turn) to stay under 120s SSE drops.
   - Past ~150k–250k tokens (or ~15+ turns), consider `/compact` or a fresh session instead of drifting to ~500k auto-compaction.
3. **Swarm worker briefs**:
   - Antigravity does not mount MCP/rules/`SessionStart` into swarm workers. When briefing codebase/QA workers, include:
     - (a) `>150k`/bulk image delegation,
     - (b) parallel ranged `read_file` (`<=200` lines), and
     - (c) direct CLI commands (`node "<plugin>/dist/mcp-server.mjs" --cli ...`; `--cli --help` for all flags; modifiers precede their query):
       - `--cli check --compact "c1" "c2"`
       - `--cli search --path src --text "foo" --git "status --short"`
       - `--cli outline a.ts b.ts`
       - `--cli edit --best-effort --from-file <edits.json>` (or `--file <json>` / `--stdin <<'EOF'`).

---

## 2. Quick Schemas (Only Needed Under `toolLoading: "lazy"`)

Under the default `toolLoading: "eager"` mode, Antigravity natively injects full JSON schemas (including required `toolSummary`) for all 5 `mcp_agy-fast_fast_*` tools. Under `lazy` mode (`call_mcp_tool` with `ServerName: "agy-fast_fast"`), use the compact signatures below instead of spending a turn reading `mcp/agy-fast_fast/*.json`:

- `batch_search`: `{ cwd?, queries: [{ type: "text"|"regex"|"glob"|"fuzzy"|"git", pattern, path?, glob?, fileType?, multiline?, outputMode?: "content"|"files_with_matches"|"count", sortBy?: "path"|"mtime", caseSensitive?, contextLines?: 0..10, maxResults?: 1..200 }], maxChars?: 500..8800 }` (1–20; `pattern` required; `*`/`{a,b}`, no `|`; read-only git)
- `apply_edits`: `{ cwd?, edits: [{ path, hunks?: [{ target, replacement, startLine?, endLine?, replaceAll? }], create?: string, overwrite?: boolean }], dryRun?, bestEffort?, diff?, verify?: string, verifyTimeoutSec?, maxVerifyChars?: 300..7500 }` (1–50; `create` XOR `hunks`; `bestEffort` defaults to `true` for `>=3` files when omitted)
- `quick_outline`: `{ cwd?, paths: string[], maxChars?: 1000..8800 }` (max 40)
- `read_slices`: `{ cwd?, outlines?: string[], slices?: [{ path, ranges: [[startLine, endLine], ...] }], lineRanges?: string[], maxChars?: 1000..8800 }` (`outlines` max 40; `slices`/`lineRanges` max 30; `lineRanges`: `"path:s-e,s2-e2"`)
- `run_checks`: `{ cwd?, commands: [{ name?, command, cwd?, timeoutSec? }], concurrency?: 1..8, timeoutSec?, outputMode?: "compact"|"full", maxChars?: 500..8800 }` (1–12)
