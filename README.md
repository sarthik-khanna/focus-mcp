# focus-mcp

[![CI](https://github.com/sarthik-khanna/focus-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/sarthik-khanna/focus-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**An MCP server that makes Claude Code work on one component instead of reading your whole repo.**

Ask Claude Code to "change the button in the pricing card" and it usually greps around, opens several whole files, and burns tokens on code that has nothing to do with the change. `focus-mcp` gives it four small, read-only tools that return only the exact component it needs. Less context, fewer tokens, tighter edits.

```
You:  "Change the PricingCard button text to Start Free"
        |
        v
find_target("PricingCard")        -> top files + symbol line ranges (a few lines)
get_component(file, "PricingCard") -> just that component + the imports it really uses
who_imports(file)                  -> who else uses it (only if it looks shared)
        |
        v
Edit tool changes only those lines. The rest of the repo is never read.
```

## Tools

| Tool | What it does | Output cap |
|---|---|---|
| `find_target` | Finds the right file/symbol/line from a component name, visible text, className, `data-testid` or file name | 5 results |
| `get_component` | Returns one component/function (numbered lines) plus only the imports it uses, with resolved local paths. Omit `symbol` for a file outline | 400 lines |
| `get_lines` | A small slice of any file (CSS, config, context around a line) | 200 lines |
| `who_imports` | Lists files that import a given file, so you know the blast radius before editing shared UI | 30 files |

All tools are **read-only**. `.env`, keys and `.pem` files are blocked, and nothing outside the project root can be read.

## Install

Requires Node.js 20+ and [Claude Code](https://code.claude.com).

### Option A: from npm (once published)

```bash
claude mcp add focus --scope user -- npx -y focus-mcp
```

On native Windows, wrap `npx` with `cmd /c`:

```powershell
claude mcp add focus --scope user -- cmd /c npx -y focus-mcp
```

### Option B: from source

```bash
git clone https://github.com/sarthik-khanna/focus-mcp.git
cd focus-mcp
npm install
npm run build
```

Then register it with an absolute path (`--scope user` makes it available in every project):

```bash
# macOS / Linux
claude mcp add focus --scope user -- node "$(pwd)/dist/index.js"
```

```powershell
# Windows PowerShell
claude mcp add focus --scope user -- node "$PWD\dist\index.js"
```

> In Windows **cmd** use `%CD%` instead of `$PWD`. In PowerShell `%CD%` is not expanded.

Check it: run `claude mcp list`, or open Claude Code in any project and type `/mcp`. You should see `focus` with 4 tools.

## Make Claude actually use it (important)

Installing the server is not enough. Claude needs a rule telling it to use these tools first.

1. Copy [`CLAUDE.snippet.md`](CLAUDE.snippet.md) into your project's `CLAUDE.md`, or into `~/.claude/CLAUDE.md` to apply it to every project.
2. Merge [`settings.snippet.json`](settings.snippet.json) into `.claude/settings.json`. It pre-approves the `focus` tools and denies reads of `node_modules`, build output, lock files and `.env`.

Then just ask normally:

> Change the PricingCard button text to "Start Free"

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `FOCUS_ROOT` | current working directory | Project root to scan. Claude Code starts the server in your project folder, so you normally do not set this. Do not set it globally, or every project will search the same folder |
| `FOCUS_IGNORE` | none | Extra comma-separated folder names to skip (always skipped: `node_modules`, `.git`, `.next`, `dist`, `build`, `out`, `coverage`, `public`) |

Example: `claude mcp add focus -e FOCUS_ROOT=/path/to/project -- node /path/to/focus-mcp/dist/index.js`

## How it works

- `find_target` scores files by file-name match, top-level symbol match, and text/className hits, then returns the top few.
- `get_component` finds the declaration, ends the block with a bracket-depth scan, and keeps only imports whose names appear in that block.
- No index, database or network calls. It scans the project on demand and caches the file list for a few seconds.

## Honest limitations

- Component end-lines come from bracket counting. It is accurate on normally formatted code; for unusual formatting use `get_lines`. A tree-sitter parser is on the roadmap.
- Only top-level symbols are found (not components nested inside other functions).
- Vue, Svelte, Astro and HTML files are searchable, but there is no symbol parsing for them yet. Use `find_target` then `get_lines`.
- Every MCP tool definition costs a few tokens per session. Four tools keeps that small.
- If you already tell Claude Code the exact file path, it can go straight there. This tool helps most in larger repos, or when you only know the component name or on-screen text.
- Token savings depend on your repo and prompts. Measure your own with `/context` before and after.

## Development

```bash
npm install
npm test        # builds, then runs an end-to-end test over stdio against examples/sample-app
```

## Roadmap

- tree-sitter based symbol ranges
- Vue / Svelte single-file component support
- Tailwind class search
- Monorepo awareness (multiple roots)

Issues and pull requests are welcome.

## License

[MIT](LICENSE) © Sarthik Khanna ([GitHub](https://github.com/sarthik-khanna) · [LinkedIn](https://www.linkedin.com/in/sarthik-khanna-05650a276))
