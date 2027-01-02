# FERS MCP server

An MCP server for structural finite-element analysis. It lets an AI agent build a structural model, load it,
solve it and check its members to the Eurocodes, AISC 360 or ACI 318, instead of estimating by hand. The model is solved
on your own machine by the FERS engine (Rust compiled to WebAssembly), inside this process: nothing is uploaded.

- npm: [`@ferscloud/fers-mcp`](https://www.npmjs.com/package/@ferscloud/fers-mcp). Hosted endpoint, for clients
  that cannot start a program: `https://ferscloud.com/api/mcp`. Documentation: [ferscloud.com/mcp](https://ferscloud.com/mcp).
- Python SDK, Claude skill and Claude Code plugin: [FERS_core](https://github.com/Jeroen124/FERS_core).

## Connect

Node.js 18 or newer. Claude Code:

```
claude mcp add --transport stdio fers -- npx -y @ferscloud/fers-mcp
```

Claude Desktop, Cursor and most other clients:

```json
{
  "mcpServers": {
    "fers": { "command": "npx", "args": ["-y", "@ferscloud/fers-mcp"] }
  }
}
```

VS Code (`.vscode/mcp.json`) uses `servers` instead of `mcpServers`. Codex, ChatGPT desktop and the other options:
[ferscloud.com/mcp](https://ferscloud.com/mcp#local).

## Build your own agent

Any MCP client can start the server, so an agent you write yourself can use it too. With the Python MCP SDK:

```python
server = StdioServerParameters(command="npx", args=["-y", "@ferscloud/fers-mcp"])
```

List the tools, give them to your language model and pass its calls on. Every solve answers with a `verdict`: when
`usable` is false, your agent should report no number. A complete example is in
[Build an agent](https://ferscloud.com/docs/build-an-agent).

An agent that you offer to other people needs its own agreement: info@ferscloud.com.

## What it does

- **Models:** 3D frames, trusses and beams, with end releases, hinges, rigid offsets and cables, and plates or
  shells with openings. Built from a few numbers (`create_beam`, `create_frame`), from any node and member graph
  (`build_model`), or from an IFC file exported by a BIM program (`import_ifc`).
- **Solid parts:** one part of any shape, from a STEP file (`import_step`) or from an outline, its holes and a
  thickness (`add_plate_surface`). It is held and loaded by its faces, and the answer gives its stresses in three
  dimensions: the greatest, where they are and how far they may be off.
- **Analyses:** first- and second-order (P-Delta) statics, natural frequencies, linear buckling (α_cr), and
  seismic to EN 1998-1 (response spectrum or lateral force), and a time history under artificial or measured ground
  motions.
- **Loads:** load cases, EN 1990 combinations (recommended values or the Dutch annex) or ASCE 7-22 ones generated in
  one call, self weight, and EN 1993-1-1 sway and bow imperfections. Wind and snow on a rectangular hall with a flat
  or gable roof to EN 1991 (`add_wind_snow_loads`), from the site you give.
- **Checks:** steel members to EN 1993-1-1 or AISC 360-22, timber members to EN 1995-1-1, and reinforced concrete
  beams, columns and slabs to EN 1992-1-1 or ACI 318-19, each rule with its demand, capacity and working, and an HTML
  hand-calculation report.
- **Sections:** European (IPE, HEA, HEB, HEM, UPE, RHS, SHS, CHS, L), UK (UB, UC, PFC) and US (W, HP, HSS, Pipe)
  libraries, or a section of your own (`create_section`).
- **Units:** the model's own, SI by default.

All tools and prompts, listed from the server itself: [TOOLS.md](TOOLS.md).

**Not covered:** masonry and connection design; wind and snow on other shapes than that hall (give the loads);
foundations.

## Limits

Free for non-commercial use, with models up to 100 members. Commercial use, and models up to 10,000 members, need a
FERS Pro API key ([ferscloud.com/pricing](https://ferscloud.com/pricing)), set as `FERS_API_KEY`. With a key, the
server sends only that key to FERS Cloud, for a 30-minute solve token that the engine checks offline. Without one,
nothing leaves your machine.

## Build from source

```
npm ci
npm run build   # dist/fers-mcp.cjs
npm run smoke   # runs it over stdio: checks a beam, solves a frame, imports an IFC file
```

## How it is checked

FERS is written by a structural engineer, with AI coding tools. The server's tests run before every release,
and the published package is installed into an empty folder and driven over stdio before it goes to npm. The
engine is held to closed-form beam results and nine NAFEMS benchmarks
([FERS_core/tests](https://github.com/Jeroen124/FERS_core/tree/main/tests)); each benchmark's target, result
and error is on [ferscloud.com/nafems](https://ferscloud.com/nafems), solved live in your browser.

This repository is updated at every release, and its version is the npm version. Changes are made in the main
FERS codebase, so pull requests are not merged here; issues are welcome.

## Licence

PolyForm Strict 1.0.0: free for any non-commercial purpose. Commercial use needs a paid FERS Cloud plan
([ferscloud.com/pricing](https://ferscloud.com/pricing)). See [LICENSE](LICENSE).
