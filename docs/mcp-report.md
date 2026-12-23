# MCP for Tether (issue #122, phase 3 of #113): the stock extension point does not exist

**Status: report only, no bridge written.** The ticket says to check first whether a Pi Durable app can use Pi's MCP
support (`packages/mcp` in `earendil-works/pi`) through a stock extension point, and to stop and report instead of
writing a bridge if it cannot. It cannot. This is the evidence, what a bridge here would cost, and the options.

Nothing in `src/` changed. No MCP server is configured, no dependency was added, no secret was written anywhere.

## The answer in one line

`@earendil-works/pi-durable` has no MCP extension point, in the pinned version (1.4.0) or the latest (1.11.0), and
upstream declined to add one on purpose (earendil-works/pi#10837, closed `not_planned`, label `no-action`). `pi-mcp` is
a host-agnostic MCP **client**; turning its tools into Durable tools is app-level work, which Pi's own two Durable apps
each did for themselves (`apps/p2/plugins/mcp`, 18 files / 3666 lines; `apps/roam/plugins/mcp`, 42 files / 6889 lines).

## Evidence

### 1. pi-durable ships no MCP surface

Pinned `@earendil-works/pi-durable@1.4.0`:

- 42 exported names, none containing `mcp`; the `exports` map has no `./mcp` subpath.
- Dependencies are `chord`, `pi-ai`, `pi-codemode`, `pi-telemetry`, `photon`, `diff`, `typebox`. No `pi-mcp`.
- Every mention of MCP in `dist/` is prose in a doc comment, never code:
  `dist/harness/agent.js:72`, `dist/harness/types.d.ts:260`, `dist/tool-search/tool-search.js:11-12`,
  `dist/codemode/codemode.d.ts:157`, `dist/codemode/describe.d.ts:10` — all of them describe tools that an MCP server
  *would* bring ("such as MCP tools", "an MCP server connecting"), never a loader.

Latest `@earendil-works/pi-durable@1.11.0`: no `./mcp` subpath in `exports`, and `grep -rn "McpClient\|pi-mcp"
packages/durable/` finds nothing. The durable CHANGELOG mentions MCP only as a source of tools the host brings.

What pi-durable does provide is generic hosting: `defineExtension`, `defineTool`, deferred tools, `tool_search`
(`./tool-search`) and code mode (`./codemode`). A Durable app **can host** MCP-shaped tools; it cannot **load** MCP
servers.

### 2. pi-mcp is a client, not a Durable extension

`@earendil-works/pi-mcp@1.4.0` exports `McpClient`, `StdioTransport`, `StreamableHttpTransport`, `toLlmContent`.
Version 1.11.0 adds the naming and config helpers `createMcpToolName`, `mcpNamespace`, `normalizeMcpInputSchema`,
`limitMcpContent`, `validateMcpServerConfig` (added in 1.5.1). Its dependencies are `cross-spawn` (plus `pi-schema` at
1.11.0) and never `pi-durable`, so it cannot know what a Durable tool is.

### 3. The one existing "MCP extension" is not for Durable apps

`@earendil-works/pi-coding-agent` exports `createMcpExtension()` (`packages/coding-agent/src/extensions/mcp/index.ts:315`),
but it is written against the coding agent's own `ExtensionAPI`
(`packages/coding-agent/src/core/extensions/types.ts:1675`) and coding-agent does not depend on pi-durable at all
(its dependencies are `pi-agent-core`, `pi-ai`, `pi-codemode`, `pi-mcp`, `pi-schema`, `pi-tui`, …). Tether is a Durable
app (`createRegistry`, `Harness`, `defineExtension` from `@earendil-works/pi-durable`), so it cannot install that
extension. The coding agent's own example for a non-coding-agent host is an example, not a package:
`packages/agent/examples/mcp-codemode/tools.ts` writes its own adapter.

### 4. Upstream declined it on purpose

earendil-works/pi issue **#10837, "durable: MCP extension for Harness hosts"** (opened 2026-10-12) asked for exactly
`@earendil-works/pi-durable/mcp`: `createMcpExtension({ servers, exposure?, auth? })`, tools as
`mcp__<server>__<tool>`, replay policy from MCP annotations, connections owned by the extension, and `mcp.json` loading
shared with the coding agent. It was **closed nine seconds after it was opened**, with state reason `not_planned` and label
`no-action`. The issue says why: "the bridge itself lives only in the coding agent's
`AgentSession` extension. Each durable host would otherwise rebuild config loading, exposure, OAuth, and the tool
mapping."

### 5. Pi's own Durable apps each wrote their own

The monorepo plan `apps/p2/docs/mcp-durable.md` puts the work in the app layer, not in a package: WP6, WP7 and WP8 are
all `apps/p2/plugins/mcp/` (18 TypeScript files, 3666 lines), of which `tools.ts` alone (469 lines) is the
MCP-tool-to-Durable-tool mapping. Pi Roam has the same shape again (`apps/roam/plugins/mcp/`, 42 files, 6889 lines).
The plan's WP4 even notes the naming helpers were optional and would be copied into the app ("If skipped, WP6 copies
`createMcpToolName` and `mcpNamespace` into p2 and notes the duplication"); they later moved into `pi-mcp` (1.5.1), but
the *extension* did not follow them.

### 6. The client half does work, live

To keep the finding on solid ground, `pi-mcp` was run against a public read-only MCP server, with both the pinned 1.4.0
and the latest 1.11.0. It lists three tools and answers a call:

```
server: {"name":"DeepWiki","version":"4.0.2"}
tool count: 3
first tools: ask_wiki_question, read_wiki_contents, read_wiki_structure
chosen: read_wiki_contents
isError: false
content head: "# Page: Overview\n\n# Overview\n\n<details>\n<summary>Relevant source files</summary>\n..."
```

So the client is fine; the missing piece is precisely the Durable side. That server sends no tool `annotations`
(`annotations: null` for all three tools), so "read-only" cannot be inferred from `readOnlyHint` here either — which
matches the ticket's rule that read-only comes from Tether's own config.

## Why no bridge was written here

1. The ticket says to stop and report when there is no stock extension point. There is none.
2. The merge bar for this repo forbids glue: "no new hand-rolled script, wrapper, poller or harness; vendor extension
   points only". A Tether-local MCP loader is exactly that: a hand-rolled wrapper around `pi-mcp`.
3. It would be a third implementation of the same bridge, in a repo whose whole point is to be small.

## What a bridge here would cost, and the traps

For the smallest useful version — one server, tools mapped to Durable `ToolRegistration`s, ask-first on everything
except tools config marks read-only — the work is: a config reader, a connector (connect, list tools, call tool,
reconnect, close), a name/schema mapper, the ask-first wrapper, and tests. That is the shape of p2's `tools.ts` (469
lines) plus its config file and connector. The traps, checked against this repo:

- **Version gap.** Tether pins pi-durable 1.4.0; upstream's plugin targets 1.11.0. In 1.4.0 there is no
  `ToolNamespace`, no `Extension.namespace`/`namespaces`, no `pending` namespaces (so a "server still connecting"
  namespace cannot be declared), and `Wrap` has no `kind` field. Upstream's namespace and pending machinery cannot be
  copied as written.
- **`pi-mcp` is not a dependency yet.** Tether has no `pi-mcp` dependency at all, and the pinned 1.4.0 lacks the
  naming helpers (`createMcpToolName` arrived in 1.5.1), so the names would have to be built locally or the version
  bumped.
- **Two owner-only files.** `/package.json` (adding `pi-mcp`), `/src/config.ts` (server config) and `/src/approval.ts`
  (the ask-first rule) are `@nish3451` alone in `.github/CODEOWNERS`. A bridge cannot land without Nish.
- **The ask-first guard is already the right shape.** `src/approval.ts:176` reads `const rule = tool.askFirst ?? true;`
  — so a tool that says nothing asks, which is the ticket's "default is ask" — and the guard resolves tools by name
  from the registry snapshot (`src/app.ts:114`), so any tool installed in the registry inherits it. A read-only MCP tool
  would set `askFirst: false` explicitly; every other MCP tool would ask and log `approval_filed`
  (`src/approval.ts:195`). No new guard is needed.
- **Secrets stay out of git.** Server credentials belong in the env file the unit loads (README: Configuration), never
  in git, and no server should ship enabled by default.

## Options for Nish

1. **Wait for upstream.** File or support `@earendil-works/pi-durable/mcp` in the shape of #10837, and use it when it
   lands. Zero code now, phase 3 waits, and Tether would need a pi-durable bump past 1.4.0. This is upstream's own
   chosen shape, and pi-agents was the asker, so a second Durable app asking for it is worth saying out loud there.
2. **Build it in Tether now, app-layer**, the way p2 and roam do: a small `src/mcp.ts` plus config, behind
   `TETHER_MCP_*` settings, no default servers. Several hundred lines, plus the owner-only changes above, and it is a
   third copy of a bridge that upstream declined to ship.
3. **Narrow phase 3 to the ticket's proof** — one server, one read-only tool, one non-read-only tool that asks — as a
   deliberate first slice, with the config general enough to add servers later. This is option 2 scoped as small as it
   can be, and it is the only one that can show the ask-first behaviour end to end soon.

Recommendation: **3 if phase 3 must land now, 1 if it can wait.** Either way the first server should be Nish's choice,
not the lane's.

## What was not done, on purpose

- No MCP server is configured, and none is enabled by default.
- No dependency was added (`package.json` is owner-only anyway).
- No secret was created or read.
- No bridge, wrapper or loader was written.
- The live check in section 6 ran `pi-mcp` outside this repo; it changed nothing here.
