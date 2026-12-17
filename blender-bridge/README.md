# 3DCellForge Blender Live-Sync Bridge (`blender-bridge/`)

Zero-dependency Python bridge + Blender 4.x/5.x Add-on for one-click **"Send to Blender"** from the 3DCellForge web studio or MCP server.

## Security Guarantees

1. **Strict Loopback Binding**: Refuses any non-loopback host (`0.0.0.0` or LAN IPs are blocked with HTTP `403`).
2. **Bearer + HMAC-SHA256 Authentication**: Requires constant-time `Authorization: Bearer <token>` or `X-Bridge-Signature: sha256=<hex>` verification.
3. **Strict Extension Allowlist & Path Traversal Block**: Only `.glb`, `.gltf`, `.ply`, `.splat`, and `.spz` with valid headers are accepted; `.py`, `.blend`, `..`, and path separators are rejected (`400`).
4. **Bounded Staging Cache**: Keeps at most `BLENDER_MAX_STAGED_FILES` (default `12`) staged files and automatically unlinks oldest files.

## Quickstart

```bash
# 1. Start local loopback receiver
python3 blender-bridge/bridge_server.py

# 2. In Blender 4.x/5.x:
#    Edit -> Preferences -> Add-ons -> Install from Disk -> select blender-bridge/addon.py
#    Open 3D Viewport Sidebar (N) -> 3DCellForge -> enable Live Sync
```

## Offline Security & Contract Tests

```bash
python3 -m unittest discover -s blender-bridge -p "test_*.py" -v
```
