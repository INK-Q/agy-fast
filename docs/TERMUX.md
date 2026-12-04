# Termux & Search Engine Configuration Guide

## 1. `AGY_FAST_SEARCH_ENGINE` Configuration

`batch_search` supports `AGY_FAST_SEARCH_ENGINE` (`auto` | `rg` | `node`, default `auto`):

- `auto` (default): Uses the pure-Node engine for single-file targets (avoiding `rg` process spawn overhead) and `ripgrep` (`rg`) for directories when `rg` is available on `PATH` (falling back to pure-Node automatically if `rg` is missing or fails to spawn).
- `rg`: Forces `ripgrep` for all `text`/`regex` queries (when available).
- `node`: Forces the pure-Node fallback for all `text`/`regex` queries.

## 2. Termux Compatibility Notes

- **Command execution**: In Antigravity CLI on Termux, built-in `run_command` may fail with `fork/exec .../agy.real: invalid argument`. Use `agy-fast`'s `run_checks` (`outputMode: "compact"`) for shell checks.
- **Direct file reads**: Prefer built-in `read_file(StartLine, EndLine)` for known line ranges; reserve `read_slices` for multi-file small-range batches or paired `outlines`.
- **Progressive search**: Start broad `batch_search` scans with `outputMode: "count"` or `"files_with_matches"` before `"content"` to stay within the 8.8 KB inline budget.
- **Timeout & recovery**: Keep `run_checks` / `apply_edits(verify)` `timeoutSec <= 45`. Retry only idempotent read-only tools (`batch_search`, `quick_outline`, `read_slices`, `apply_edits` with `dryRun: true`).

## 3. Permission Behavior (`EACCES` / `EPERM`)

- Unreadable files (`chmod 000`) or directories do not abort the entire `batch_search` query.
- Readable files return normal matches, and an explicit warning (`[warning: skipped unreadable file(s)/dir(s) due to permission denied]`) is appended to the query output.
- Fatal non-permission errors (such as invalid regex syntax or invalid glob patterns) still fail fast and surface the underlying diagnostic.

## 4. Hidden-File Glob Semantics

- Default searches skip hidden files and hidden directories (e.g. `.hidden.js`, `.secret/`).
- Standard globs (`*.js`, `**/*.js`, `{*.js,*.ts}`) and negation globs (`!**/*.ts`) do **not** implicitly enable hidden files; both `rg` and `node` engines enforce identical filtering.
- Hidden files/directories are included only when explicitly targeted by the glob (e.g. `.hidden.js`, `**/.hidden.js`, `.secret/*.js`, `src/.nested/*.js`, `{*.js,.hidden.js}`).

## 5. Update & Rollback Guidance

- Place local Termux rule overrides in `rules/AGENTS.local.md` (preserved across updates).
- Before updating `agy-fast`, back up any locally patched `dist/mcp-server.mjs` and record its SHA-256. Never blindly re-apply a patch if the upstream `dist/mcp-server.mjs` SHA-256 has changed; re-audit first.
- To roll back a local patch, restore the backed-up `dist/mcp-server.mjs` and verify with `node --check dist/mcp-server.mjs`.
