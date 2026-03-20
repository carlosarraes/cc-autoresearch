# cc-autoresearch

Claude Code plugin port of [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch).

## Scope

This port keeps the autoresearch loop:

- `init_experiment`, `run_experiment`, `log_experiment`
- `autoresearch.jsonl` session persistence
- optional `autoresearch.checks.sh` backpressure checks
- `METRIC name=value` line parsing from benchmark output
- MAD-based confidence scoring (noise floor detection)
- auto-revert on discard/crash/checks_failed (autoresearch files preserved)
- `autoresearch.config.json` support (`workingDir`, `maxIterations`)
- `autoresearch.sh` guard (enforces using the benchmark script)
- skill-driven setup and resume flow

This port does **not** include Pi-only UI:

- status widget and inline/fullscreen dashboard
- `/autoresearch` command and keyboard shortcuts
- auto-resume on context limit
- system prompt injection via Pi hooks
- streaming output with rolling buffer

## Layout

- `.claude-plugin/plugin.json` - Claude Code plugin manifest
- `.mcp.json` - local MCP server wiring
- `scripts/autoresearch-mcp.mjs` - stdio MCP server
- `skills/autoresearch-create/SKILL.md` - ported skill

## Install

From this directory:

```bash
npm install
```

## Local use

For local development, Claude Code loads plugins directly from a path with `--plugin-dir`:

```bash
cd ~/plugins
claude --plugin-dir ./cc-autoresearch
```

You can also use the absolute path:

```bash
claude --plugin-dir ~/plugins/cc-autoresearch
```

Inside Claude Code:

- run `/help` to confirm the plugin loaded
- run `/reload-plugins` after editing the plugin
- use `/cc-autoresearch:autoresearch-create` to invoke the skill explicitly

## Notes on local vs installed

- `--plugin-dir` is the documented local testing path for plugins
- this loads the plugin for the current session only
- marketplace-installed plugins are cached by Claude Code, but `--plugin-dir` uses your working copy directly
- if a local `--plugin-dir` plugin has the same name as an installed marketplace plugin, the local one takes precedence for that session

## Validation and debugging

If Claude Code is installed locally, these are the useful checks:

```bash
claude plugin validate ~/plugins/cc-autoresearch
claude --debug --plugin-dir ~/plugins/cc-autoresearch
```

## Notes

- The MCP tools require an explicit `cwd` parameter because the server runs as a standalone process.
- `log_experiment` auto-commits on `keep`.
- `discard`, `crash`, and `checks_failed` auto-revert code changes while preserving autoresearch session files.
