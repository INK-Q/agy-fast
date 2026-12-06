# agy-fast Tool Routing

Batch N operations into 1 `agy-fast_fast` call to minimize cloud safety checks, and use built-in `read_file` (~7ms, 0 cloud check, 46 KB/call) for allowlisted reads.

| Task | Preferred Tool |
| :--- | :--- |
| `1–2` unknown files `<=800` lines OR known line ranges | Parallel built-in `read_file` (`StartLine`/`EndLine` `<=200` lines/call) |
| Unknown file `>800` lines OR `>=3` unknown `>300`-line files | `quick_outline` (then parallel ranged `read_file`; avoid `read_slices` for `>150` lines) |
| `>=2` `text`/`regex`/`glob`/`fuzzy`/read-only `git` queries | Single `batch_search` call (explicit `cwd`; start broad scans with `files_with_matches`/`count`) |
| `>=2` hunks/files OR edit + inline `verify` | `apply_edits` (omit bounds on unique blocks; `bestEffort` defaults `true` for `>=3` files) |
| `>=2` non-interactive shell cmds (or 1 noisy `>10 KB` cmd) | `run_checks` (keep single short commands on `run_command`) |

- Check the `SessionStart` snapshot before `ls`/`git status`; avoid 2 parallel calls to the same `agy-fast_fast` tool in one turn.
- Extended latency/cache hygiene tips & `lazy`-mode schemas live in `docs/LATENCY_HYGIENE.md`; personal overrides go in `rules/AGENTS.local.md`.
