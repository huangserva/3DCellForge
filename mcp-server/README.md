# 3DCellForge MCP Server (`mcp-server/`)

Standard **Model Context Protocol (MCP 2024-11-05)** stdio JSON-RPC 2.0 server for driving 3DCellForge from Claude Code, Cursor, Codex, or any MCP-compatible AI agent.

## Exposed Tools

| Tool | Description |
| --- | --- |
| `list_demo_assets` | List built-in `.glb` and `.splat/.spz` starter assets with exact byte sizes |
| `get_engine_status` | Query configured cloud/local 3D providers, 4090 GPU bridge, and Blender bridge health |
| `submit_3d_job` | Submit an image-to-3D generation job (`rodin`, `tripo`, `fal`, `meshy`, `hunyuan`, `local-trellis2`, `local-sharp`) |
| `check_3d_job` | Poll status of a submitted generation job |
| `run_local_preprocess` | Run $0 offline background cutout (Alpha PNG) + Depth Map locally in Node |
| `send_to_blender` | Push a validated local asset (`/generated-models/...` or `/api/3d/local-model/...`) to the loopback Blender bridge |

## Security Model

- `STUDIO_API_BASE` is strictly restricted to loopback (`127.0.0.1`, `localhost`, `::1`).
- Tool arguments cannot override backend URLs, bridge endpoints, or API tokens.
- `send_to_blender` rejects external URLs and path traversal (`..`, `\`, symlinks outside allowed roots).

## Quick Start

```bash
# Run directly (newline-delimited or Content-Length framed JSON-RPC over stdio)
node mcp-server/index.mjs

# Run automated unit + live stdio integration tests
node --test mcp-server/test-mcp.mjs
```

See [`client-configs.example.json`](./client-configs.example.json) for ready-to-paste Claude Code, Cursor, and Codex configurations.
