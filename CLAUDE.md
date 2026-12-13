# mongocamp-nuxt

## Project Memory
When architectural decisions are made during conversation (technology choices,
pattern selections, trade-off resolutions), use the `save_decision` MCP tool
to record them. Query past decisions with `query_memory`, then `get_decisions`
for the full record of the ones you need. Relevant decisions are loaded into
context automatically at session start and before file edits; honor them.
Full documentation: `.claude/memory-instructions.md`

## Brain
Project knowledge lives in `brain/` (entry point: `brain/index.md`, notes linked with `[[wikilinks]]`).
- Delegate brain lookups to the `codebase-explorer` agent instead of reading notes in the main session.
- Before changing the REST client, Nuxt module or dev workflow, have it read the matching note in `brain/codebase/`.
- Check `brain/codebase/open-issues.md` before starting a fix.
- Plans are in `brain/plans/`; read a feature's `overview.md` before touching it.
- Request only the relevant note and return a short summary, not the whole folder.
