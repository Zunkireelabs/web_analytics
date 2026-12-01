---
name: agent-browser
description: Browser checks on the SuperRank dashboard (local or staging) with agent-browser: open pages, snapshot, click, fill, screenshot, verify acceptance criteria. Use for any "open it in the browser" check. Trial since 2026-11-22 against Claude in Chrome (OPS ticket pending); report how it compared.
allowed-tools: Bash(agent-browser:*)
---

# agent-browser (trial) for SuperRank

1. Before the first command, run `agent-browser skills get core` and follow it. It ships with the CLI, so it is always the current version. Install if missing: `brew install agent-browser && agent-browser install`.
2. Use your own session: `agent-browser session id --scope worktree --prefix srank`, then pass `--session <name>` on every command.
3. **Targets:** the local dashboard (`http://localhost:3002`, or Vite dev on `:5173`; see `TEAMMATE-SETUP.md`) or staging only. Never run write actions (approve a draft, change a client or site, trigger an implementer, send a report email) against the production dashboard. Production is the `PROD_DOMAIN` deploy; if unsure which one a URL is, ask.
4. **Logins:** use a dedicated test account, saved once with `agent-browser auth save` (password via `--password-stdin`, never in a file or the repo). Do not copy Sadin's or Yukta's Chrome profile. If a flow needs a real logged-in session, use Claude in Chrome for that step and say so.
5. **Client sites:** checking a client's live website is read-only. The design-preservation rules in `CLAUDE.md` still apply to anything you then change.
6. **Trial log:** at the end of each browser check, append to the ticket or handoff: what you checked, what worked, what failed or hung, a rough count of tool calls, and whether Claude in Chrome would have been easier. Put it under the "Not verified" list if anything was not checked. Dev Environment Manager collects these.
7. Known issues to watch (from the CLI's open issues): 30 s hangs on `eval`/`close`, confirm dialogs blocking `press`, cross-origin iframes. If one hits, say so rather than retrying in a loop.
