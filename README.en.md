<div align="center">

# WorkBuddy to Figma

**Draw Figma UIs with WorkBuddy, read the design back, and generate project-aware code.**

[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Figma](https://img.shields.io/badge/Figma-Plugin%20API-0D99FF)](https://www.figma.com/plugin-docs/)

[简体中文](README.md) · **English**

[Prompt install](#prompt-install) · [Install](#install) · [Workflow](#workflow) · [Architecture](#architecture) · [Contributing](#contributing)

</div>

WorkBuddy to Figma lets WorkBuddy drive a local Figma plugin over MCP, closing the loop of drawing UI → reading the design back → generating code. It talks to Figma's open plugin API instead of the official MCP service, so it requires no paid seat and is not bound by official call quotas.

## Prompt install

**Recommended.** Copy the prompt below and send it to WorkBuddy — it will walk you through installation and connection:

```text
Install WorkBuddy to Figma for me:
https://github.com/XingChenwa/WorkBuddy-to-Figma

Follow the install steps in the README, run node install.mjs to generate
the paired plugin, and write the MCP server into ~/.workbuddy/mcp.json
(the original is backed up automatically).
Then tell me the full path to manifest.json and guide me through importing
it into Figma. Remind me to trust workbuddy-figma under
Discover → Mine → Add → Custom connector. Remind me to run the plugin in
the target file and keep the window open. Finally, confirm the connection
with figma_status and read the current selection once to verify the
read/write link. If already installed, just update the repo and remind me
to re-run the plugin.
```

## Install

Prerequisites: Node.js (≥ 18), the WorkBuddy desktop app, and the Figma desktop app. Figma must be the desktop client — the web version cannot load local development plugins.

```bash
git clone https://github.com/XingChenwa/WorkBuddy-to-Figma
cd workbuddy-figma
node install.mjs
```

`install.mjs` does three things:

1. Generates a random pairing secret that lives only on this machine;
2. Writes that secret into a copy of the Figma plugin (in `~/Documents/workbuddy-figma-plugin/`) and prints the path to its `manifest.json`;
3. Registers the MCP server in `~/.workbuddy/mcp.json` (backing up the original first).

Four manual steps remain:

1. **Restart WorkBuddy** — MCP configuration is read only at startup.
2. **Authorize the connector** — go to Discover → Mine → Add → Custom connector, find `workbuddy-figma`, and click "Trust".
3. **Import the plugin** — in Figma, `Plugins → Development → Import plugin from manifest…`, then pick the `manifest.json` that `install.mjs` printed.
4. **Run the plugin** — launch it in the target file and keep the window open; closing it disconnects.

Verify the whole link with `node selftest.mjs` (no Figma needed — it simulates a plugin connection). Once everything passes, say "check Figma connection status" in WorkBuddy to confirm.

## Workflow

The full loop in four steps:

```
Request → ① draw UI (use_figma) → ② read design back (get_design_context) → ③ read project conventions (project_index/match) → ④ generate code (LLM)
```

### ① Draw UI

WorkBuddy runs a script on the canvas via `use_figma`, with `figma` (native API) and `$fig` (Builder DSL) available:

```js
const page = $fig.frame('Home', {
  layoutMode: 'VERTICAL', itemSpacing: 16, padding: 24, cornerRadius: 12,
  fills: [{ type: 'SOLID', color: wb.color('#FFFFFF') }],
});
page.text('Title', { characters: 'Welcome', fontSize: 24, fontName: { family: 'Inter', style: 'Bold' } });
await $fig.done();
```

Or use `import_scene` to import a JSON layer tree directly.

### ② Read design back

`get_design_context` returns the node tree + CSS + screenshot — the input for code generation.

### ③ Read project conventions ★

Before generating code, use `project_index` to scan the target project (framework / components / tokens), `project_match` to map design nodes onto existing project components, and `read_component_source` to read a component's actual implementation — reuse over reinvention.

### ④ Generate code

Hand the design context and project conventions to the LLM to produce code that fits the project's real framework, components, and tokens (Web / SwiftUI / mini programs; see `skills/figma-workbench/SKILL.md`).

## Architecture

```
WorkBuddy (LLM Agent)
   ↕  MCP (JSON-RPC / stdio)
server.mjs  ← local MCP server
   ↕  HTTP long-poll (localhost, secret pairing)
Figma plugin  ← runs in the document
   ↕  Figma Plugin API
Figma document
```

Key design points:

- **Single Runtime dispatcher**: `runtime.run(method, args)` routes every operation.
- **Builder DSL**: declarative node trees committed atomically by `done()`.
- **Budgeted reads**: `snapshot` is capped by `maxNodes` / `maxBytes` / `depth`.
- **Rollback**: write failures return `cleanup.createdNodeIds` for cleanup.
- **Local security**: secret pairing, loopback-only listening, an Origin check, and response-header identity.

## Project structure

```
workbuddy-figma/
├── install.mjs          one-click install (secret, paired plugin, MCP registration)
├── server.mjs           MCP stdio server
├── selftest.mjs         end-to-end self-test
├── lib/
│   ├── bridge.mjs       HTTP long-poll bridge
│   ├── catalog.mjs      tool definitions and JSON Schema
│   └── project.mjs      project convention index
├── companion/           Figma plugin template (unpaired)
│   ├── manifest.json
│   ├── code.js          main thread (Runtime + Builder DSL)
│   └── ui.html          status panel
└── skills/figma-workbench/SKILL.md   design-to-code workflow
```

Runtime artifacts (not committed):

```
~/.workbuddy/workbuddy-figma/        pairing secret, port
~/Documents/workbuddy-figma-plugin/  paired plugin (contains local secret)
```

## Tools (31)

| Category | Tools |
|---|---|
| Manage | `figma_status`, `figma_select_document`, `figma_setup`, `figma_reconnect` |
| Draw UI | `use_figma`, `import_scene` |
| Read design | `get_design_context`, `get_metadata`, `get_selection`, `get_screenshot` (batch), `list_fonts`, `get_figjam` |
| Variables/Components | `get_variable_defs`, `get_component_context`, `search_design_system`, `get_libraries`, `create_variables`, `add_variable_modes` |
| Assets | `upload_assets`, `download_assets` |
| Component↔code | `get_local_component_links`, `set_local_component_links` |
| Motion/Capabilities | `get_motion_context`, `get_capabilities` |
| Session | `create_session` |
| Project conventions | `project_index`, `project_match`, `read_component_source`, `project_mappings`, `design_diff`, `code_connect_template` |

## Security

The pairing secret is generated locally at install time and never leaves the machine. The bridge listens on loopback only and verifies that requests come from a Figma domain, so external networks cannot reach it. The whole path runs directly between WorkBuddy, the local service, and Figma, with no third-party server in between.

## Acknowledgments

This project is **based on [DSH-to-Figma](https://github.com/Duoasa/DSH-to-Figma) (© Duoasa, MIT)**. It reuses that project's MCP + local bridge + Figma plugin link design and its Builder DSL, budgeted reads, and rollback patterns, with the server layer and plugin rewritten for WorkBuddy's MCP integration.

It also references these open-source projects (all MIT-licensed):

- [Figmote](https://github.com/Duoasa/Figmote) (© Duoasa) — inspiration for agent-driven Figma.
- [kkse7en/workbuddy-figma](https://github.com/kkse7en/workbuddy-figma) — a reference implementation for the same WorkBuddy use case.

The MCP server layer and Figma plugin are independent implementations.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
