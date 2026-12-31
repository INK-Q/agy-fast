# Using Claude-Mem Alongside `agy-fast`

Operational guide for running [Claude-Mem](https://github.com/thedotmack/claude-mem) (Apache-2.0) alongside `agy-fast` as a separate MCP server in Google Antigravity (`agy` CLI, Desktop 2.0, and IDE) or any standard MCP host.

Keeping Claude-Mem in its own MCP server preserves `agy-fast`'s single-sink network boundary (`SECURITY.md`), zero runtime dependencies, and `<= 1 MiB` bundle budget while giving sessions persistent cross-session memory.

## 1. Side-by-Side MCP Setup

Mount Claude-Mem under its own server key (`claude-mem`) alongside `agy-fast`'s `fast` server so tool names and hooks stay cleanly separated (`mcp_agy-fast_fast_*` vs. `mcp_claude-mem_*`).

### Local stdio MCP (SQLite / FTS5, zero API key required)

Requires Node.js (`^20.19.0 || >=22.12.0`) and Bun (`>=1.2.16`). Run `npx claude-mem install` once to initialize the local store and worker, then register the pinned stdio server alongside `agy-fast`:

```json
{
  "mcpServers": {
    "fast": {
      "command": "npx",
      "args": ["-y", "agy-fast"]
    },
    "claude-mem": {
      "command": "npx",
      "args": ["-y", "claude-mem@17.18.1", "mcp"]
    }
  }
}
```

> If `agy-fast` is already installed as an Antigravity plugin (`~/.gemini/config/plugins/agy-fast`), you only need to add the `claude-mem` MCP server or install the standalone Claude-Mem plugin — do not duplicate the `fast` entry.

### Hosted Streamable-HTTP MCP (optional, OAuth 2.1)

If you prefer not to run a local worker, Claude-Mem also exposes a hosted Streamable-HTTP endpoint with OAuth 2.1 PKCE + dynamic client registration (no static API keys):

```json
{
  "mcpServers": {
    "claude-mem": {
      "url": "https://cmem.ai/api/mcp"
    }
  }
}
```

## 2. Routing Division of Labor (`rules/AGENTS.local.md`)

Add a short routing block in `rules/AGENTS.local.md` (gitignored and preserved across `agy-fast` updates) with Antigravity's required YAML frontmatter so the agent knows when to reach for prior-session memory vs. live workspace I/O:

```markdown
---
trigger: always_on
---

- Use `claude-mem` (`search` -> `timeline` -> `get_observations`, scoped to the current project) to recall prior decisions, past bug fixes, and earlier session context before re-investigating history.
- Use `agy-fast` (`batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`) for all live workspace inspection, file edits, and local verification checks.
```

Keeping recall progressive (`search` index first, then `timeline` around relevant hits, then `get_observations` for selected IDs only) avoids dumping large memory payloads into active context.

## 3. Footprint & Cache Hygiene (`doctor`)

Always-on rules and extra MCP tool schemas consume startup prompt budget on every session. After adding Claude-Mem (or editing `rules/AGENTS.local.md`), run `agy-fast`'s built-in doctor check to verify both plugins stay healthy and inspect your combined rules/MCP footprint:

```bash
node ~/.gemini/config/plugins/agy-fast/scripts/install.mjs doctor
```

If you run `agy-fast` via the CLI wrapper or `npx`:

```bash
npx -y agy-fast doctor
```

To keep intra-session prompt-cache alignment high:

- Keep `rules/AGENTS.local.md` brief (a few routing lines rather than long prose).
- Leave Claude-Mem recall tools on-demand (`search` -> `timeline` -> `get_observations`) instead of injecting full historical dumps at session start.
- Confirm `agy-fast`'s `SessionStart` hook remains intact and produces no warnings in `doctor` output.
